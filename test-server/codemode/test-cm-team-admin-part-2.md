# Re-Test memory-journal-mcp — Code Mode: Team Admin & Collaboration

Test team administration (update, delete, merge tags), analytics, relationships, export, and backup through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28.4–28.9 — ~12 test cases covering team admin, analytics, relationships, IO, and backup via Code Mode.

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

## Phase 28: Team Admin & Collaboration via Code Mode

### 28.7 Team IO & Export

```javascript
// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder afterward):
const jsonExport = await mj.team.teamExportEntries({
  workspace_id: "test-ws",
  project_number: 999,
  format: 'json',
  limit: 5,
})
const mdExport = await mj.team.teamExportEntries({
  workspace_id: "test-ws",
  project_number: 999,
  format: 'markdown',
  limit: 5,
})
const tagExport = await mj.team.teamExportEntries({
  workspace_id: "test-ws",
  project_number: 999,
  format: 'json',
  tags: ['project'],
  limit: 5,
})

// Isolate markdown export/import round-trip to a caller-owned workspace so team_import_markdown
// does not attempt to overwrite foreign-authored S15-S17 seed fixtures when RBAC is inactive.
const IO_WS = 'ws-cm4-team-io'
const ioEntry = await mj.team.teamCreateEntry({
  workspace_id: IO_WS,
  project_number: 999,
  content: 'CM4 team IO export/import caller-owned entry',
  tags: ['cm4-team-io'],
})
if (!ioEntry.success) return { success: false, error: ioEntry.error }

const MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_team_export'

const ioExport = await mj.team.teamExportMarkdown({
  output_dir: MOCK_DIR,
  limit: 5,
  workspace_id: IO_WS,
  project_number: 999,
})

const ioImport = await mj.team.teamImportMarkdown({
  source_dir: MOCK_DIR,
  dry_run: true,
  workspace_id: IO_WS,
  project_number: 999,
})

const ioExtImport = await mj.team.teamImportExternal({
  source_dir: MOCK_DIR,
  source_format: 'obsidian',
  dry_run: true,
  workspace_id: IO_WS,
  project_number: 999,
})

await mj.team.teamDeleteEntry({
  workspace_id: IO_WS,
  project_number: 999,
  entry_id: ioEntry.entry.id,
})

if (!jsonExport.success) return { success: false, error: jsonExport.error }
if (!mdExport.success) return { success: false, error: mdExport.error }
if (!tagExport.success) return { success: false, error: tagExport.error }

return {
  jsonHasData: typeof jsonExport.data === 'string',
  mdHasData: typeof mdExport.data === 'string',
  tagFilterSuccess: tagExport.success,
  ioExportSuccess: ioExport.success,
  ioExportedCount: ioExport.exported_count ?? 0,
  ioImportSuccess: ioImport.success,
  ioImportDryRun: ioImport.dry_run,
  ioExtImportSuccess: ioExtImport.success,
}
```

| Check             | Expected |
| ----------------- | -------- |
| `jsonHasData`     | `true`   |
| `mdHasData`       | `true`   |
| `tagFilterSuccess` | `true`  |
| `ioExportSuccess` | `true`   |
| `ioImportSuccess` | `true` (dry run successful) |
| `ioImportDryRun`  | `true`   |
| `ioExtImportSuccess` | `true` (dry run successful) |

### 28.8 Team Backup

```javascript
// Test code:
const named = await mj.team.teamBackup({ name: 'cm4-team-backup' })
if (!named.success) return { success: false, error: named.error }
const auto = await mj.team.teamBackup({})
if (!auto.success) return { success: false, error: auto.error }
const list = await mj.team.teamListBackups({})
if (!list.success) return { success: false, error: list.error }
return {
  namedSuccess: named.success,
  namedFilename: named.filename,
  namedHasPath: !!named.path,
  namedHasSize: typeof named.sizeBytes === 'number',
  autoSuccess: auto.success,
  listTotal: list.total,
  listHasBackups: Array.isArray(list.backups),
}
```

| Check            | Expected |
| ---------------- | -------- |
| `namedSuccess`   | `true`   |
| `namedHasPath`   | `true`   |
| `namedHasSize`   | `true`   |
| `autoSuccess`    | `true`   |
| `listHasBackups` | `true`   |

### 28.9 Team Collaboration Matrix & Analytics

```javascript
// Test code:
const matrix = await mj.team.teamGetCollaborationMatrix({
  workspace_id: "test-ws",
  project_number: 999,
})
if (!matrix.success) return { success: false, error: matrix.error }

// Return key properties to prove Code Mode boundary bindings work seamlessly
return {
  success: matrix.success,
  hasTotalAuthors: typeof matrix.totalAuthors === 'number',
  hasActivityList: Array.isArray(matrix.authorActivity),
  hasEntriesNum: typeof matrix.totalEntries === 'number',
}
```

| Check             | Expected |
| ----------------- | -------- |
| `success`         | `true`   |
| `hasTotalAuthors` | `true`   |
| `hasActivityList` | `true`   |
| `hasEntriesNum`   | `true`   |

---


## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_update_entry(workspace_id: "test-ws")` updates content, tags, and type
- `team_update_entry(workspace_id: "test-ws")` correctly rejects stale versions via optimistic locking (`VERSION_CONFLICT`)
- `team_delete_entry(workspace_id: "test-ws")` soft-deletes team entries
- `team_merge_tags(workspace_id: "test-ws")` consolidates tags — source removed, entries re-tagged
- `team_get_statistics` returns `totalEntries`, `entriesByType`, `authors`
- `team_link_entries(workspace_id: "test-ws")` creates relationships with duplicate detection
- `team_visualize_relationships(workspace_id: "test-ws")` returns Mermaid diagram with node/edge counts
- `team_export_entries(workspace_id: "test-ws")` exports JSON and markdown with filters
- `team_export_markdown`, `team_import_markdown`, and `team_import_external` complete markdown round-trips within `ALLOWED_IO_ROOTS` for caller-owned workspaces
- `team_backup` creates named and auto-named backups
- `team_list_backups` returns backup metadata
- `team_get_collaboration_matrix` correctly streams analytics through Code Mode bindings
- Team batch operations execute successfully via Code Mode and fallback aliases resolve correctly
- Team soft-delete recovery (`team_restore_entry`, `team_list_deleted_entries`) is functional via Code Mode scripts
- Keyset cursor pagination and archiving filters (`isArchived`) are supported on team entries via Code Mode scripts
