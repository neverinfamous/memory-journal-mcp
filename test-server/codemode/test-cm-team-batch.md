# Re-Test memory-journal-mcp — Code Mode: Team Batch Operations

Test team batch operations through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28.4b — ~5 test cases.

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

## Phase 28: Team Batch via Code Mode

### 28.4b Team Batch Operations

```javascript
// Test code:
// Batch Create
const bCreated = await mj.team.teamBatchCreateEntries({
  workspace_id: "test-ws",
  project_number: 999,
  entries: [
    { content: 'CM4 team batch 1' },
    { content: 'CM4 team batch 2' }
  ]
})
if (!bCreated.success) return { success: false, error: bCreated.error }
const [id1, id2] = bCreated.entryIds

// Batch Update (including per-item auto_index: false)
const bUpdated = await mj.team.teamBatchUpdateEntries({
  workspace_id: "test-ws",
  project_number: 999,
  updates: [
    { entry_id: id1, content: 'CM4 team batch 1 updated', auto_index: false }
  ]
})
const bBadAutoIndex = await mj.team.teamBatchUpdateEntries({
  workspace_id: "test-ws",
  project_number: 999,
  updates: [
    { entry_id: id1, content: 'bad auto_index', auto_index: 'yes' }
  ]
})

// Batch Delete
const bDeleted = await mj.team.teamBatchDeleteEntries({
  workspace_id: "test-ws",
  project_number: 999,
  entry_ids: [id1, id2],
  permanent: true
})

// Verify Aliases
const bAliasCreated = await mj.team.batchCreate({
  workspace_id: "test-ws",
  project_number: 999,
  items: [
    { content: 'CM4 team alias 1' }
  ]
})
const bAliasUpdated = await mj.team.batchUpdate({
  workspace_id: "test-ws",
  project_number: 999,
  items: [
    { id: bAliasCreated.entryIds[0], content: 'CM4 team alias 1 updated' }
  ]
})
const bAliasDeleted = await mj.team.batchDelete({
  workspace_id: "test-ws",
  project_number: 999,
  ids: bAliasCreated.entryIds,
  permanent: true
})

return {
  bCreateSuccess: bCreated.success,
  bCreateCount: bCreated.entryIds?.length === 2,
  bUpdateSuccess: bUpdated.success,
  badAutoIndexRejected: bBadAutoIndex.code === 'VALIDATION_ERROR',
  bDeleteSuccess: bDeleted.success,
  bDeleteCount: bDeleted.deletedCount === 2,
  aliasSuccess: bAliasCreated.success && bAliasUpdated.success && bAliasDeleted.success
}
```

| Check              | Expected |
| ------------------ | -------- |
| `bCreateSuccess`   | `true`   |
| `bCreateCount`     | `true`   |
| `bUpdateSuccess`   | `true`   |
| `badAutoIndexRejected` | `true` |
| `bDeleteSuccess`   | `true`   |
| `bDeleteCount`     | `true`   |
| `aliasSuccess`     | `true`   |

---

## Success Criteria

- Team batch operations execute successfully via Code Mode and fallback aliases resolve correctly
