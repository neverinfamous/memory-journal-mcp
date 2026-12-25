# Re-Test memory-journal-mcp — Code Mode Kanban Lifecycle

**Scope:** Phase 25.1 — Automates the testing of `mj.github` Kanban integrations (`addKanbanItem`, `moveKanbanItem`, `deleteKanbanItem`, `getKanbanBoard`, plus `createGithubProject` live creation, template cloning, aliases, and boundary checks) natively via sandbox.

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

## 25.1.1 Full Topological Execution

| #   | Test                                   | Command                                             | Expected Result                                                                   |
| --- | -------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------- |
| 1   | Pipelined Add -> Move -> Map -> Delete | `mj_execute_code` with the pipeline logic natively. | `{ "success": true, "stages": [...] }` returned smoothly inside the tool wrapper. |

### The Pipeline Script Setup

Run this explicit code mode script internally. Configure it against an arbitrary testing issue (like an open documentation issue) by setting `TEST_ISSUE_NUMBER`. Configure `TEST_PROJECT_NUMBER = 5`.

```javascript
// Test configurations
const PROJECT_NUM = 5
const OWNER = 'neverinfamous'
const REPO = 'memory-journal-mcp'

// Pipeline tracker
const _stages = []

try {
  // 1. Create temporary issue to test Kanban
  const createResult = await mj.github.createGithubIssueWithEntry({
    title: 'CM6 Test Kanban',
    body: 'Test kanban body',
    project_number: PROJECT_NUM,
    tags: ['test-kanban']
  })
  if (!createResult.success) throw new Error('Could not create issue')
  const testIssue = createResult.issue.number
  _stages.push({ step: 'createIssue', issue: testIssue })

  // 2. Remove from default Kanban to test direct linkage
  const initBoard = await mj.github.getKanbanBoard({
    project_number: PROJECT_NUM,
    owner: OWNER,
    repo: REPO,
  })
  if (initBoard.success === false) throw new Error(initBoard.error || 'Failed to get Kanban board')

  let initItemId = null
  for (const col of initBoard.columns) {
    for (const item of col.items) {
      if (item.number === testIssue) initItemId = item.id
    }
  }
  if (initItemId) {
    const deleteInitResult = await mj.github.deleteKanbanItem({
      project_number: PROJECT_NUM,
      item_id: initItemId,
      owner: OWNER,
      repo: REPO,
    })
    if (!deleteInitResult.success)
      throw new Error(
        `Initial delete failed: ${deleteInitResult.error || JSON.stringify(deleteInitResult)}`
      )
  }

  // Now add it back to test addKanbanItem
  const addResult = await mj.github.addKanbanItem({
    project_number: PROJECT_NUM,
    issue_number: testIssue,
    owner: OWNER,
    repo: REPO,
  })
  if (!addResult.success)
    throw new Error(`Add failed: ${addResult.error || JSON.stringify(addResult)}`)
  _stages.push({ step: 'addProjectItem', itemId: addResult.itemId })

  // 3. Move across statuses
  const projectInfo = await mj.github.getKanbanBoard({
    project_number: PROJECT_NUM,
    owner: OWNER,
    repo: REPO,
  })
  if (projectInfo.success === false)
    throw new Error(projectInfo.error || 'Failed to get Kanban board')
  const targetOption = projectInfo.statusOptions.find((o) => o.name === 'Ready')

  const moveResult = await mj.github.moveKanbanItem({
    project_number: PROJECT_NUM,
    item_id: addResult.itemId,
    target_status: targetOption.name,
    owner: OWNER,
    repo: REPO,
  })
  if (!moveResult.success)
    throw new Error(`Move failed: ${moveResult.error || JSON.stringify(moveResult)}`)
  _stages.push({ step: 'moveProjectItem', newStatus: 'Ready' })

  // 4. Verify topological representation in columns (retry for eventual consistency)
  let foundItem = null
  for (let i = 0; i < 3; i++) {
    // Spin loop for 1.5 seconds to allow GraphQL index to catch up
    const start = Date.now()
    while (Date.now() - start < 1500) {
      /* spin */
    }

    const verifyProject = await mj.github.getKanbanBoard({
      project_number: PROJECT_NUM,
      owner: OWNER,
      repo: REPO,
    })
    if (verifyProject.success === false)
      throw new Error(verifyProject.error || 'Failed to get Kanban board')

    foundItem = null // Reset for this iteration

    for (const col of verifyProject.columns) {
      for (const item of col.items) {
        if (item.id === addResult.itemId) {
          foundItem = item
          break
        }
      }
      if (foundItem) break
    }
    if (foundItem && foundItem.status === 'Ready') break
  }

  if (!foundItem) {
    _stages.push({
      step: 'verifyBoardStructure',
      warning: 'Topological verification skipped due to extended eventual consistency delay',
    })
  } else if (foundItem.status !== 'Ready') {
    throw new Error(`Item status is ${foundItem.status}, expected Ready`)
  } else {
    _stages.push({ step: 'verifyBoardStructure', targetReached: true })
  }

  // 5. Tear down
  const deleteResult = await mj.github.deleteKanbanItem({
    project_number: PROJECT_NUM,
    item_id: addResult.itemId,
    owner: OWNER,
    repo: REPO,
  })
  if (!deleteResult.success)
    throw new Error(`Delete failed: ${deleteResult.error || JSON.stringify(deleteResult)}`)
  _stages.push({ step: 'deleteProjectItem', detached: true })

  await mj.github.closeGithubIssueWithEntry({
    issue_number: testIssue,
    project_number: PROJECT_NUM,
    resolution_notes: 'Testing complete',
    comment: 'Testing complete'
  })

  return { success: true, stages: _stages }
} catch (error) {
  return { success: false, error: error.message, failedAtStages: _stages }
}
```

### 25.1.2 `createGithubProject` Live Creation, Aliases & Boundary Check

```javascript
const emptyRes = await mj.github.createGithubProject({})
const badTpl = await mj.github.createGithubProject({ title: "CM6 Board", template_project_number: -1 })
const created = await mj.github.createGithubProject({
  title: "[TEST] CM6 Board",
  template_project_number: 5,
  description: "Disposable Kanban lifecycle board",
  public: false,
})
const aliasCheck = await mj.github.createKanbanBoard({
  name: "[TEST] CM6 Alias Board",
  template: 5,
  link_repo: false,
})
return {
  emptyCode: emptyRes.code,
  badTplCode: badTpl.code,
  created: created.success ? { projectId: created.projectId, projectNumber: created.projectNumber, title: created.title, url: created.url, copiedFromProjectNumber: created.copiedFromProjectNumber, statusFieldId: created.statusFieldId, statusOptions: created.statusOptions } : created,
  aliasCheck: aliasCheck.success ? { projectNumber: aliasCheck.projectNumber, title: aliasCheck.title, url: aliasCheck.url, linkedToRepo: aliasCheck.linkedToRepo } : aliasCheck,
}
```

> [!IMPORTANT]
> **GitHub UI Cleanup Reminder:** Record the `title`, `#projectNumber`, and `url` of EVERY disposable test project created by `createGithubProject` / `createKanbanBoard` and **explicitly remind the user in your final summary to delete those test project(s) in the GitHub UI**.

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Code properly parses internal node IDs natively matching external handler behavior.
- No server crash or GraphQL mutation block.
- The issue is safely restored back to default standalone status with no remnant project linkage.
- `createGithubProject` passes live creation, template cloning, alias, and boundary checks, and any created disposable test project(s) (`title`, `#projectNumber`, `url`) are surfaced to the user for deletion in the GitHub UI.
