# Re-Test memory-journal-mcp — Code Mode: Core CRUD

Test core CRUD operations through the Code Mode `mj.*` API bridge: create, read, update, delete with full parameters and error paths.

**Scope:** 1 tool (`mj_execute_code`), Phase 20 — ~15 test cases covering CRUD via Code Mode.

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

## Phase 20: Core CRUD via Code Mode

### 20.1 Create Entry — Full Parameters

```javascript
// Test code:
const entry = await mj.core.createEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM3 full-params test entry',
  entry_type: 'technical_note',
  tags: ['codemode3-test', 'full-params'],
  pr_number: 99,
  pr_status: 'open',
  workflow_run_id: 555,
  workflow_name: 'test-ci',
  workflow_status: 'completed',
  is_personal: false,
  auto_index: false,
})
const badAutoIndex = await mj.core.createEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM3 bad auto_index test',
  auto_index: 'yes',
})
return {
  success: entry.success,
  id: entry.entry?.id,
  type: entry.entry?.entryType,
  prNumber: entry.entry?.prNumber,
  prStatus: entry.entry?.prStatus,
  workflowRunId: entry.entry?.workflowRunId,
  workflowName: entry.entry?.workflowName,
  workflowStatus: entry.entry?.workflowStatus,
  projectNumber: entry.entry?.projectNumber,
  isPersonal: entry.entry?.isPersonal,
  badAutoIndexRejected: badAutoIndex?.success === false && badAutoIndex?.code === 'VALIDATION_ERROR',
}
```

| Check            | Expected           |
| ---------------- | ------------------ |
| `success`        | `true`             |
| `type`           | `"technical_note"` |
| `prNumber`       | `99`               |
| `prStatus`       | `"open"`           |
| `workflowRunId`  | `555`              |
| `workflowName`   | `"test-ci"`        |
| `workflowStatus` | `"completed"`      |
| `projectNumber`  | `999`              |
| `isPersonal`           | `false`            |
| `badAutoIndexRejected` | `true`             |

### 20.2 Create with share_with_team

```javascript
// Test code:
const entry = await mj.core.createEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM3 shared entry for team verification',
  share_with_team: true,
  tags: ['codemode3-team'],
})
return {
  success: entry.success,
  sharedWithTeam: entry.sharedWithTeam,
  author: entry.author,
  entryId: entry.entry?.id,
}
```

| Check            | Expected         |
| ---------------- | ---------------- |
| `success`        | `true`           |
| `sharedWithTeam` | `true`           |
| `author`         | Non-empty string |

### 20.2.1 Create with workspace_id and Verify Isolation

```javascript
// Test code:
// Create an entry in workspace ws-a
const entryA = await mj.core.createEntry({
  content: 'CM3 workspace-a entry',
  workspace_id: 'ws-a',
  project_number: 999
})

// Search in workspace ws-b (should be empty for our string)
const searchB = await mj.search.searchEntries({
  query: 'CM3 workspace-a entry',
  workspace_id: 'ws-b'
})

// Get recent from workspace ws-a (should contain the entry)
const recentA = await mj.core.getRecentEntries({
  limit: 10,
  workspace_id: 'ws-a'
})

return {
  success: entryA.success,
  workspaceA: entryA.entry?.workspaceId,
  searchBCount: searchB.count,
  recentAContains: recentA.entries?.some(e => e.content === 'CM3 workspace-a entry')
}
```

| Check             | Expected |
| ----------------- | -------- |
| `success`         | `true`   |
| `workspaceA`      | `"ws-a"` |
| `searchBCount`    | `0`      |
| `recentAContains` | `true`   |

### 20.3 Create Entry — Error Paths

| Test                 | Code                                                                                                      | Expected Result                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Invalid type         | `return await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "test", entry_type: "invalid" });`        | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |
| Invalid significance | `return await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "test", significance_type: "invalid" });` | `{ success: true, entry: { significanceType: null, tags: ["significance:invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |
| Empty content        | `return await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "" });`                                   | `{ success: false, error: "..." }` min length error (`VALIDATION_ERROR`) |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.
- See part 2 for remaining success criteria.
