# Re-Test memory-journal-mcp — Code Mode: Team Admin

Test team administration (update, delete, merge tags, restore) through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28.4 — ~8 test cases.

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

## Phase 28: Team Admin Core via Code Mode

### 28.4 Team Admin

```javascript
// Test code:
const created = await mj.team.teamCreateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM4 initial team content',
})
if (!created.success) return { success: false, error: created.error }
const id = created.entry.id

const updated = await mj.team.teamUpdateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: id,
  content: 'CM4 updated team content',
  tags: ['cm4-updated-team'],
  entry_type: 'technical_note',
  auto_index: false,
})
const badAutoIndex = await mj.team.teamUpdateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: id,
  content: 'CM4 bad auto_index',
  auto_index: 'yes',
})
const verify = await mj.team.teamGetEntryById({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: id,
})
if (!verify.success) return { success: false, error: verify.error }
const v1 = verify.entry?.version

let conflictCaught = false
const update2 = await mj.team.teamUpdateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: id,
  expected_version: v1 - 1, // deliberately stale (it incremented on previous update)
  content: 'CM4 locking update 2'
})
if (!update2.success && (update2.code === 'VERSION_CONFLICT' || update2.error?.includes('Version conflict'))) {
  conflictCaught = true
}
// Merge tags
const mergeSource = await mj.team.teamCreateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM4 merge source',
  tags: ['cm4-team-old'],
})
const merged = await mj.team.teamMergeTags({
  workspace_id: "test-ws",
  project_number: 999,
  source_tag: 'cm4-team-old',
  target_tag: 'cm4-team-new',
})
const afterTags = await mj.team.teamListTags({ workspace_id: "test-ws", project_number: 999 })
const oldGone = !afterTags.tags?.some((t) => t.name === 'cm4-team-old')
const newExists = afterTags.tags?.some((t) => t.name === 'cm4-team-new')

// Soft delete and recovery
const toDelete = await mj.team.teamCreateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM4 delete and recover me',
})
const deleted = await mj.team.teamDeleteEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: toDelete.entry.id,
})
const deletedList = await mj.team.teamListDeletedEntries({
  workspace_id: "test-ws",
  project_number: 999,
})
if (!deletedList.success) return { success: false, error: deletedList.error }
const isDeleted = deletedList.entries?.some((e) => e.id === toDelete.entry.id)
const restored = await mj.team.teamRestoreEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: toDelete.entry.id,
})
const verifyDeleted = await mj.team.teamListDeletedEntries({
  workspace_id: "test-ws",
  project_number: 999,
})
const isNoLongerDeleted = !verifyDeleted.entries?.some((e) => e.id === toDelete.entry.id)

// Archiving & Keyset pagination
const archived = await mj.team.teamUpdateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: toDelete.entry.id,
  is_archived: true,
})
const verifyArchived = await mj.team.teamGetEntryById({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: toDelete.entry.id,
})
const isArchived = verifyArchived.entry?.isArchived === true

// Clean up temporary test entries (preserving S1-S17 seed fixtures)
await mj.team.teamDeleteEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: id,
})
await mj.team.teamDeleteEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: mergeSource.entry.id,
})
await mj.team.teamDeleteEntry({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: toDelete.entry.id,
})

const pag1 = await mj.team.teamGetRecent({ workspace_id: "test-ws", project_number: 999, limit: 2 })
const hasCursor = typeof pag1.next_cursor === 'string'

return {
  updateSuccess: updated.success,
  badAutoIndexRejected: badAutoIndex.code === 'VALIDATION_ERROR',
  contentUpdated: verify.entry?.content === 'CM4 updated team content',
  typeUpdated: verify.entry?.entryType === 'technical_note',
  mergeSuccess: merged.success,
  oldTagGone: oldGone,
  newTagExists: newExists,
  deleteSuccess: deleted.success,
  isDeleted,
  restoreSuccess: restored.success,
  isNoLongerDeleted,
  isArchived,
  hasCursor,
  conflictCaught,
}
```

| Check               | Expected |
| ------------------- | -------- |
| `updateSuccess`     | `true`   |
| `badAutoIndexRejected` | `true` |
| `contentUpdated`    | `true`   |
| `typeUpdated`       | `true`   |
| `mergeSuccess`      | `true`   |
| `oldTagGone`        | `true`   |
| `newTagExists`      | `true`   |
| `deleteSuccess`     | `true`   |
| `isDeleted`         | `true`   |
| `restoreSuccess`    | `true`   |
| `isNoLongerDeleted` | `true`   |
| `isArchived`        | `true`   |
| `hasCursor`         | `true`   |
| `conflictCaught`    | `true`   |

---

## Success Criteria

- `team_update_entry(workspace_id: "test-ws")` updates content, tags, and type
- `team_update_entry(workspace_id: "test-ws")` correctly rejects stale versions via optimistic locking (`VERSION_CONFLICT`)
- `team_delete_entry(workspace_id: "test-ws")` soft-deletes team entries
- `team_merge_tags(workspace_id: "test-ws")` consolidates tags — source removed, entries re-tagged
- Team soft-delete recovery (`team_restore_entry`, `team_list_deleted_entries`) is functional via Code Mode scripts
- Keyset cursor pagination and archiving filters (`isArchived`) are supported on team entries via Code Mode scripts
