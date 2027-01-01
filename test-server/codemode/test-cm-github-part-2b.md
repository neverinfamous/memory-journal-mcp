# Re-Test memory-journal-mcp — Code Mode: GitHub Tools (Part 2b)

Test GitHub issue lifecycle, milestone CRUD, insights, Copilot reviews, and cleanup via Code Mode (`mj.github.*`).

**Scope:** 1 tool (`mj_execute_code`), Phase 25C (Part 2b) — Issue Lifecycle, Milestone CRUD, Repo Insights, Copilot Reviews, and Cleanup.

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

### 25.4 Issue Lifecycle & Milestone CRUD

> [!CAUTION]
> Creates and closes real GitHub issues and milestones. Clean up in Phase 25.6.

```javascript
// Test code — Issue Lifecycle (Execute with mj_execute_code repo parameter: 'memory-journal-mcp'):
const created = await mj.github.createGithubIssueWithEntry({
  title: 'CM4 Test: Code Mode Issue',
  body: 'Created via Code Mode test',
  labels: ['test'],
  project_number: 5,
  tags: ['codemode4-test'],
})
const issueNum = created.issue?.number

const closed = await mj.github.closeGithubIssueWithEntry({
  issue_number: issueNum,
  resolution_notes: 'CM4 test complete',
  comment: 'Closing via Code Mode',
  move_to_done: true,
  project_number: 5,
})

const alreadyClosed = await mj.github.closeGithubIssueWithEntry({
  issue_number: issueNum,
})

return {
  createSuccess: created.success,
  issueNumber: issueNum,
  hasJournal: !!created.journalEntry,
  hasProject: !!created.project,
  closeSuccess: closed.success,
  closeHasKanban: !!closed.kanban,
  kanbanMoved: closed.kanban?.moved,
  alreadyClosedError: alreadyClosed.success === false,
  alreadyClosedMsg: alreadyClosed.error,
}
```

| Check                | Expected |
| -------------------- | -------- |
| `createSuccess`      | `true`   |
| `hasJournal`         | `true`   |
| `closeSuccess`       | `true`   |
| `kanbanMoved`        | `true`   |
| `alreadyClosedError` | `true`   |

```javascript
// Test code — Milestone CRUD (Execute with mj_execute_code repo parameter: 'memory-journal-mcp'):
const ms = await mj.github.createGithubMilestone({
  title: 'CM4 Test Milestone',
  description: 'Created via Code Mode',
  due_on: '2026-12-31',
})
const msNum = ms.milestone?.number

const updated = await mj.github.updateGithubMilestone({
  milestone_number: msNum,
  description: 'Updated via Code Mode',
})

const closed = await mj.github.updateGithubMilestone({
  milestone_number: msNum,
  state: 'closed',
})

const detail = await mj.github.getGithubMilestone({
  milestone_number: msNum,
})

const deleted = await mj.github.deleteGithubMilestone({
  milestone_number: msNum,
  confirm: true,
})

return {
  createSuccess: ms.success,
  msNumber: msNum,
  updateSuccess: updated.success,
  closeSuccess: closed.success,
  detailState: detail.milestone?.state,
  deleteSuccess: deleted.success,
}
```

| Check           | Expected   |
| --------------- | ---------- |
| `createSuccess` | `true`     |
| `updateSuccess` | `true`     |
| `detailState`   | `"closed"` |
| `deleteSuccess` | `true`     |

### 25.4b Project v2 Creation (`createGithubProject`) & Manual UI Cleanup Reminder

```javascript
// 1. Strict boundaries & validation errors:
const blankErr = await mj.github.createGithubProject({ title: "   " })
const badTplErr = await mj.github.createGithubProject({ title: "X", template_project_number: 0 })
const missingTplErr = await mj.github.createGithubProject({ title: "X", template_project_number: 99999 })

// 2. Live creation with template cloning + param aliases:
const created = await mj.github.createGithubProject({
  title: "[TEST] CM4 Board",
  template_project_number: 5,
  description: "Disposable Code Mode test board",
  public: false,
})
// Verify method & param aliases (name, short_description, template_project, template, link_repo: false):
const aliasCreated = await mj.github.createProject({
  name: "[TEST] CM4 Alias Board",
  short_description: "Disposable alias test board",
  template_project: 5,
  link_repo: false,
})

return {
  blankErrCode: blankErr.code,
  badTplCode: badTplErr.code,
  missingTplCode: missingTplErr.code,
  createdProject: created.success ? { number: created.projectNumber, title: created.title, url: created.url, copiedFrom: created.copiedFromProjectNumber, statusCount: created.statusOptions?.length ?? 0, hasNextStep: !!created.nextStep } : created,
  aliasProject: aliasCreated.success ? { number: aliasCreated.projectNumber, title: aliasCreated.title, url: aliasCreated.url, linkedToRepo: aliasCreated.linkedToRepo } : aliasCreated,
}
```

> [!IMPORTANT]
> **GitHub UI Cleanup Reminder:** Record the `title`, `#projectNumber`, and `url` of EVERY disposable test project created by `createGithubProject` / `createProject` (e.g., `[TEST] CM4 Board`, `[TEST] CM4 Alias Board`) and **explicitly remind the user in your final summary to delete those test project(s) in the GitHub UI** (do NOT rely on `gh project delete` or leave them unreported).

### 25.5 Repo Insights & Copilot Reviews

```javascript
// Test code (Execute with mj_execute_code repo parameter: 'memory-journal-mcp'):
const stars = await mj.github.getRepoInsights({})
const traffic = await mj.github.getRepoInsights({ sections: 'traffic' })
const all = await mj.github.getRepoInsights({ sections: 'all' })

// Copilot reviews (use a dynamic PR number across open/closed PRs)
const prs = await mj.github.getGithubPrs({ state: 'all', limit: 1 })
const prNum = prs.pullRequests?.[0]?.number
let reviewed = null
if (prNum) {
  reviewed = await mj.github.getCopilotReviews({ pr_number: prNum })
}

return {
  hasStars: typeof stars.stars === 'number',
  hasForks: typeof stars.forks === 'number',
  trafficHasClones: traffic.traffic?.clones !== undefined || traffic.error !== undefined,
  allSections: all.success !== false && typeof all.stars === 'number',
  reviewState: reviewed ? reviewed.state || (reviewed.success === false ? 'none' : null) : 'none',
  reviewComments: reviewed ? reviewed.commentCount : 0,
}
```

| Check         | Expected                              |
| ------------- | ------------------------------------- |
| `hasStars`    | `true`                                |
| `hasForks`    | `true`                                |
| `reviewState` | String (`"none"`, `"approved"`, etc.) |

### 25.6 GitHub Cleanup

> [!IMPORTANT]
> Run after all Phase 25 tests. Check for any unclosed test issues or milestones, and collect any disposable GitHub test projects (`title`, `#projectNumber`, `url`) for the final GitHub UI deletion reminder.

| Cleanup Step             | Code                                                                                                                                                                                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remove test Kanban items | `const b = await mj.github.getKanbanBoard({ project_number: 5 }); const testItems = b.columns?.flatMap(c => c.items ?? []).filter(i => i.title?.includes("CM4")) ?? []; for (const item of testItems) { await mj.github.deleteKanbanItem({ project_number: 5, item_id: item.id }); } return { removed: testItems.length };` |
| Delete test DB entries   | `const hits = await mj.search.searchEntries({ query: "CM4 Test: Code Mode Issue", mode: "fts", is_personal: true, include_team: false, limit: 10 }); const ids = (hits.entries ?? []).filter(e => e.content?.includes("CM4 Test: Code Mode Issue")).map(e => e.id); for (const entry_id of ids) { await mj.admin.deleteEntry({ entry_id, permanent: true }); } return { deleted: ids };` |
| Verify no orphans        | `const b = await mj.github.getKanbanBoard({ project_number: 5 }); const testItems = b.columns?.flatMap(c => c.items ?? []).filter(i => i.title?.includes("CM4")); return { orphans: testItems?.length ?? 0 };`                                                    |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- All 19 GitHub tools callable via `mj.github.*`
- `get_github_context` returns repo and branch info
- `get_github_issues` and `get_github_prs` support `state` filter (open/closed/all)
- Single issue/PR lookups return expected fields
- Nonexistent issue/PR/milestone return structured errors
- Kanban board returns columns with statusOptions
- `move_kanban_item` with invalid status returns error with `availableStatuses`
- Issue lifecycle (create → close) works end-to-end via Code Mode
- `close_github_issue_with_entry` returns error for already-closed issues
- Milestone CRUD lifecycle (create → update → close → delete) works via Code Mode
- `get_repo_insights` returns star/fork data
- `get_copilot_reviews` returns review state
- `createGithubProject` passes live creation, template cloning (`template_project_number: 5`), method/param aliases, and boundary error checks
- Disposable test projects recorded for GitHub UI deletion (`title`, `#projectNumber`, `url`) and surfaced to the user in the final summary
- All other test artifacts cleaned up
