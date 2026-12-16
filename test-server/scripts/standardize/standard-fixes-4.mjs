export function applyStandardFixes4(file, fixedContent) {
  // Fix legacy hallucinated note in admin tests
  fixedContent = fixedContent.replace(/> \*\*Note:\*\* `?registerProject`? is an Admin method but is intentionally exposed exclusively via Code Mode API[^\r\n]*\r?\n(?:> [^\r\n]*\r?\n)*/g, '');

  if (file === 'test-workspace-isolation.md') {
    fixedContent = fixedContent.replace(/team_create_entry\(workspace_id: "alpha", content: "Team alpha plan", workspace_id: "test-ws"\)/g, 'team_create_entry(workspace_id: "alpha", content: "Team alpha plan")');
    if (!fixedContent.includes('unregistered workspaces, pass `project_number: 999`')) {
      fixedContent = fixedContent.replace(
        /## Phase 17: Workspace Isolation\r?\n\r?\n### 17\.1 Workspace Initialization/,
        [
          '## Phase 17: Workspace Isolation',
          '',
          '> [!NOTE]',
          '> - Because `"alpha"` and `"beta"` are unregistered workspaces, pass `project_number: 999` on `create_entry`, `team_create_entry`, and `team_search` (and verify `create_entry` / `team_create_entry` / `team_search` reject unregistered workspaces without `project_number` with `VALIDATION_ERROR`). Sharing `project_number: 999` across `"alpha"`, `"beta"`, and `"test-ws"` verifies strict `workspace_id` tenant isolation even within the same `project_number`.',
          '> - Permanently delete disposable `"alpha"` and `"beta"` entries afterward (`delete_entry(..., permanent: true)` and `team_batch_delete_entries(..., permanent: true)`) so `S1–S17` seed fixtures remain intact.',
          '',
          '### 17.1 Workspace Initialization',
        ].join('\n')
      );
    }
    fixedContent = fixedContent.replace(
      /\| Create in Alpha \| `create_entry\(workspace_id: "alpha", content: "Initial research on neural networks for NLP\."\)` \| `success: true`, entry created with `workspaceId: "alpha"` \|/,
      '| Create in Alpha | `create_entry(workspace_id: "alpha", project_number: 999, content: "Initial research on neural networks for NLP.")` | `success: true`, entry created with `workspaceId: "alpha"`, `projectNumber: 999` |'
    );
    fixedContent = fixedContent.replace(
      /\| Create in Beta \| `create_entry\(workspace_id: "beta", content: "Quarterly financial projections for Q3\."\)` \| `success: true`, entry created with `workspaceId: "beta"` \|/,
      '| Create in Beta | `create_entry(workspace_id: "beta", project_number: 999, content: "Quarterly financial projections for Q3.")` | `success: true`, entry created with `workspaceId: "beta"`, `projectNumber: 999` |'
    );
    fixedContent = fixedContent.replace(
      /\| Team create \| `team_create_entry\(workspace_id: "alpha", content: "Team alpha plan"\)` \| Entry created in alpha team DB \|/,
      '| Team create | `team_create_entry(workspace_id: "alpha", project_number: 999, content: "Team alpha plan")` | Entry created in alpha team DB (`workspaceId: "alpha"`, `projectNumber: 999`) |'
    );
    fixedContent = fixedContent.replace(
      /\| Team search \| `team_search\(workspace_id: "beta", query: "alpha"\)` \| Returns 0 entries \|/,
      '| Team search | `team_search(workspace_id: "beta", project_number: 999, query: "alpha")` | Returns 0 entries |'
    );
  }
  if (file === 'test-core-admin-backup.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Tag management, entry export, and backup\/restore operations\./,
      '**Scope:** Backup and restore operations (`backup_journal`, `list_backups`, `cleanup_backups`, `restore_backup`).'
    );
    const backupBody = [
      '### 5.2 Backup & Restore',
      '',
      '> [!NOTE]',
      '> To verify `revertedChanges.entries` alongside `revertedChanges.tagMerges`, create a disposable entry after `test-backup` before running `restore_backup(filename: "test-backup.db", confirm: true)` (the restore reverts the disposable entry so `S1–S17` stay intact), and clean up temporary test backup files afterward.',
      '',
      '| Test                  | Command/Action                                              | Expected Result                                                                                    |',
      '| --------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |',
      '| Create backup         | `backup_journal(name: "test-backup")`                       | Backup file created with `success`, `filename`, `path`, `sizeBytes`                                |',
      '| Auto-named backup     | `backup_journal`                                            | Backup created with auto-generated timestamped name                                                |',
      '| List backups          | `list_backups`                                              | Shows backup files with metadata including `path` field                                            |',
      '| Cleanup backups       | `cleanup_backups(keep_count: 5)`                            | Deletes old backups beyond the 5 most recent (or reports `deletedCount: 0` when ≤ 5 exist)         |',
      '| Backup path traversal | `backup_journal(name: "../../etc/passwd")`                  | Structured error: `{ success: false, error: "..." }` with `code: "PATH_TRAVERSAL"`                 |',
      '| Restore backup        | `restore_backup(filename: "test-backup.db", confirm: true)` | Restores + `revertedChanges` field (`tagMerges`, and `entries` when entry count changed)           |',
      '| Restore nonexistent   | `restore_backup(filename: "nonexistent.db", confirm: true)` | Structured error: `{ success: false, error: "Backup not found: ...", code: "RESOURCE_NOT_FOUND" }` |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `backup_journal` creates named and auto-named backups with `success`, `filename`, `path`, and `sizeBytes`',
      '- `list_backups` returns backup metadata including `path` and `backupsDirectory`',
      '- `cleanup_backups(keep_count: 5)` enforces retention count cleanly',
      '- `backup_journal` rejects names containing path traversal characters (`../`) with structured `PATH_TRAVERSAL` errors',
      '- `restore_backup` restores from `"test-backup.db"` with `confirm: true`, returning `revertedChanges`',
      '- `restore_backup` with nonexistent filename returns structured `RESOURCE_NOT_FOUND` error (`"Backup not found: ..."`) without creating orphan `pre_restore_*` snapshots',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 5\.2 Backup & Restore[\s\S]*$/, backupBody);
  }
  if (file === 'test-core-admin-batch.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Tag management, entry export, and backup\/restore operations\./,
      '**Scope:** Batch operations and database lifecycle maintenance (`batch_create_entries`, `batch_update_entries`, `batch_delete_entries`, `run_auto_prune`, `optimize_database`).'
    );
    const batchBody = [
      '### 5.3 Batch Operations',
      '',
      '> [!NOTE]',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on batch calls (unregistered `"test-ws"` requires `project_number`; `PreToolUse` also requires concrete top-level `workspace_id` on `batch_*` calls).',
      '> - Keep `S1–S17` seed fixtures intact: run `run_auto_prune` with `dry_run: true` and `optimize_database` with `dry_run: true`, and permanently delete disposable batch entries afterward (`batch_delete_entries(..., permanent: true)`).',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Batch Create            | `batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [{ content: "B1" }, { content: "B2" }])` | `{ success: true, count: 2, entries: [...] }` with two created entries and `indexStatuses`                               |',
      '| Batch Create Limit      | `batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [51 items])`                          | Structured `VALIDATION_ERROR`: `{ success: false, code: "VALIDATION_ERROR", error: "entries: Too big: expected array to have <=50 items" }` |',
      '| Batch Create No Project | `batch_create_entries(workspace_id: "test-ws", entries: [{ content: "No project" }])`                              | `{ success: false, code: "VALIDATION_ERROR" }` with `"project_number is required..."` (or item `workspace_id: ""` / `"*"` rejection) |',
      '| Batch Update            | `batch_update_entries(workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: <id1>, content: "U1", auto_index: false }, { entry_id: <id2>, content: "U2" }])` | `{ success: true, count: 2, updated: [...], notFound: [], indexStatuses: [...] }` (non-boolean `auto_index: "yes"` returns `VALIDATION_ERROR`) |',
      '| Batch Delete Atomic Abort | `batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, 999999])`                 | `{ success: false, code: "RESOURCE_NOT_FOUND", notFound: [999999] }` — aborts atomically before deleting `<id1>`         |',
      '| Batch Delete            | `batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, <id2>])`                    | `{ success: true, count: 2, deleted: [<id1>, <id2>], notFound: [], permanent: false }` (clean up with `permanent: true` afterward) |',
      '| Run Auto Prune          | `run_auto_prune(workspace_id: "test-ws", project_number: 999, dry_run: true)`                                      | `{ success: true, archivedCount, prunedCount, hardDeletedCount, dryRun: true }`                                          |',
      '| Optimize Database       | `optimize_database(target: "personal", vacuum: "auto", freelist_threshold: 0.1, dry_run: true)`                    | `{ success: true, dryRun: true }`, `integrityOk`, `foreignKeysOk`, and page/freelist metrics                             |',
      '| Optimize Invalid Thresh | `optimize_database(freelist_threshold: 1.5)`                                                                       | Structured `VALIDATION_ERROR` (`freelist_threshold: Too big: expected number to be <=1`)                                |',
      '| Strict Unknown Keys     | `batch_create_entries` / `batch_update_entries` / `batch_delete_entries` / `run_auto_prune` / `optimize_database` with `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `batch_create_entries` creates multiple entries cleanly, enforces the max 50 limit (`VALIDATION_ERROR`), and rejects missing/unregistered project scope or blank `workspace_id` (`VALIDATION_ERROR`)',
      '- `batch_update_entries` updates multiple entries and returns `{ success: true, count, updated, notFound }`',
      '- `batch_delete_entries` aborts atomically on missing IDs (`RESOURCE_NOT_FOUND`) and soft-deletes multiple entries when all IDs exist (followed by `permanent: true` cleanup)',
      '- `run_auto_prune` executes cleanly (`dry_run: true` preserving `S1–S17` seed fixtures) returning `archivedCount`, `prunedCount`, and `hardDeletedCount`',
      '- `optimize_database` executes `dry_run: true` returning integrity/FK/WAL/freelist stats and rejects invalid `freelist_threshold` values (`VALIDATION_ERROR`)',
      '- `.strict()` unknown-key validation rejects unrecognized fields across batch and lifecycle tools (`VALIDATION_ERROR`)',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 5\.3 Batch Operations[\s\S]*$/, batchBody);
  }
  if (file === 'test-core-admin-system.md') {
    fixedContent = fixedContent.replace(
      /# Re-Test memory-journal-mcp — Admin System \(Tags, Config, Audit\)/,
      '# Re-Test memory-journal-mcp — Admin System (Tags & Audit)'
    );
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Tag management, entry export, and backup\/restore operations\./,
      '**Scope:** Tag management and audit log search (`list_tags`, `merge_tags`, `search_audit_log`).'
    );
    const systemBody = [
      '## Phase 5: Admin System (Tags & Audit)',
      '',
      '### 5.1 Tags',
      '',
      '> [!NOTE]',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on tag/entry calls (unregistered `"test-ws"` requires `project_number` on `create_entry`, and omitting `workspace_id` resolves to the server CWD workspace instead of `"test-ws"`).',
      '> - Preserve `S1–S17` seed fixtures and baseline tags: permanently delete the disposable `"Test tag merge"` entry afterward (`delete_entry(..., permanent: true)`) and verify cleanup via `get_entry_by_id` and `list_tags`.',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| List tags               | `list_tags(workspace_id: "test-ws", project_number: 999)`                                                          | Returns all `"test-ws"` tags with usage counts                                                                           |',
      '| Create source tag       | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Test tag merge", tags: ["test-old"])`        | Creates `"test-old"` tag on disposable entry (pre-req)                                                                   |',
      '| Merge tags              | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "test-old", target_tag: "test-new")`         | `{ success: true, sourceTag: "test-old", targetTag: "test-new", entriesUpdated: 1, sourceDeleted: true }`               |',
      '| Verify merge            | `list_tags(workspace_id: "test-ws", project_number: 999)` + `search_entries(workspace_id: "test-ws", project_number: 999, query: "Test tag merge")` | `"test-old"` gone, `"test-new"` exists, disposable entry now has `"test-new"` tag                                        |',
      '| Merge same tag          | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "test-new", target_tag: "test-new")` (and `"TEST-NEW"`) | Structured `VALIDATION_ERROR`: `{ success: false, code: "VALIDATION_ERROR", error: "Source and target tags must be different" }` |',
      '| Merge nonexistent       | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "nonexistent-xyz", target_tag: "x")`         | Structured `RESOURCE_NOT_FOUND`: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "Tag not found: nonexistent-xyz" }` |',
      '| Blank / control tags    | `merge_tags` with `source_tag: "   "`, `target_tag: "   "`, `source_tag: "bad\\u0001tag"`, `target_tag: "bad\\ntag"`, or `workspace_id: "   "` | Structured `VALIDATION_ERROR` (`Tag name cannot be empty or whitespace.`, `Tag names must not contain control characters`, or `workspace_id cannot be empty or whitespace.`) |',
      '| Strict unknown keys     | `merge_tags` / `list_tags` with `unknown_key_xyz: 123`                                                             | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |',
      '| Cleanup disposable      | `delete_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, permanent: true)` + `get_entry_by_id` + `list_tags` | Entry deleted (`get_entry_by_id` returns `RESOURCE_NOT_FOUND`), `"test-new"` gone, `S1–S17` baseline tags intact         |',
      '',
      '### 5.2 Audit Log',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Filter by tool & limit  | `search_audit_log(tool_name: "merge_tags", limit: 5)`                                                              | `{ success: true, count, results }` with sanitized/fenced audit records for recent `merge_tags` calls                    |',
      '| Filter category/status  | `search_audit_log(category: "admin", status: false, limit: 5)`                                                     | Returns failed admin audit records matching filters                                                                      |',
      '| Filter workspace & date | `search_audit_log(workspace_id: "test-ws", project_number: 999, date_range: { start: "2026-01-01", end: "2026-12-31" }, limit: 5)` | Scoped audit results with scope `warning`                                                                                |',
      '| Audit boundaries        | `search_audit_log` with `date_range: { start: "2026-12-02", end: "2026-12-01" }`, `workspace_id: "   "`, `limit: 1001`, or `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` for each invalid input                                                                     |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `merge_tags` consolidates duplicate tags correctly — verified via `list_tags` and entry re-check (followed by permanent cleanup of the disposable entry so `S1–S17` and baseline tags remain intact)',
      '- `merge_tags` rejects same-tag (including case-insensitive), blank/control-character tags, blank `workspace_id`, unknown `.strict()` keys (`VALIDATION_ERROR`), and nonexistent source tags (`RESOURCE_NOT_FOUND`: `"Tag not found: ..."`)',
      '- `search_audit_log` returns filtered audit logs (`tool_name`, `category`, `status`, `workspace_id`/`project_number`, `date_range`) and rejects inverted date ranges, blank `workspace_id`, out-of-range `limit`, and unknown `.strict()` keys (`VALIDATION_ERROR`)',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase (?:7: Admin & Backup Tools|5: Admin System[^\n]*)[\s\S]*$/, systemBody);
  }
  if (file === 'test-core-project-admin.md') {
    const projectAdminBody = [
      '## Phase 8: Project Admin Tools',
      '',
      '### 8.1 Project Management',
      '',
      '> [!NOTE]',
      '> - `register_project`, `update_project`, and `delete_project` mutate the disk project registry regardless of `use_test_db: true`. Call `list_projects` first to record the baseline registry, use only throwaway names (`"test-proj"`, `"updated-proj"`, `"test-proj-2"`), and run `delete_project` cleanup + re-verify `list_projects` matches baseline afterward.',
      '> - When `ALLOWED_IO_ROOTS` excludes `/tmp` (e.g., Windows hosts with explicit `ALLOWED_IO_ROOTS`), `"/tmp/test-proj"` returns `VALIDATION_ERROR` (`Invalid or unsafe project path: \'/tmp/test-proj\'`); verify that rejection and substitute a throwaway path inside an active `ALLOWED_IO_ROOTS` root (`<allowed_root>/test-proj`) so the CRUD lifecycle executes cleanly.',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Baseline snapshot       | `list_projects`                                                                                                    | Returns baseline `projects`, `items`, and `data` arrays so post-test restoration can be verified                         |',
      '| Register new project    | `register_project(name: "test-proj", absolute_path: "<allowed_root>/test-proj", project_number: 99991, audit_profile: ["doc-audit"], audit_matchers: { "doc-audit": ["docs/"] })` | `{ success: true, project: { name: "test-proj", path: "...", project_number: 99991, audit_profile: ["doc-audit"], audit_matchers: { "doc-audit": ["docs/"] } } }` (no `workspace_id` or `projectName` field) |',
      '| List projects           | `list_projects`                                                                                                    | Returns all projects including `"test-proj"` (with `audit_profile` and `audit_matchers`) in `projects`, `items`, and `data` |',
      '| Get project             | `get_project(name: "test-proj")` and `get_project(project_number: 99991)`                                          | Returns `"test-proj"` details (`audit_profile`, `audit_matchers`); mismatched `get_project(name: "test-proj", project_number: 99992)` returns `VALIDATION_ERROR` |',
      '| Update project          | `update_project(name: "test-proj", new_name: "updated-proj", absolute_path: "<allowed_root>/updated-proj", project_number: 99992, audit_matchers: null)` | Project is renamed to `"updated-proj"` with updated `path`, `project_number: 99992`, and cleared `audit_matchers` |',
      '| Delete project          | `delete_project(name: "updated-proj")`                                                                             | `{ success: true, message: "Project \'updated-proj\' deleted." }`                                                        |',
      '| Get deleted project     | `get_project(name: "updated-proj")`                                                                                | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "🛠️ AUTONOMOUS HEALING: Project not found: \'updated-proj\'" }`   |',
      '| Register duplicate      | `register_project(name: "test-proj", absolute_path: "<allowed_root>/test-proj", project_number: 99991)` twice, then `"TEST-PROJ"` and `project_number: 99991` on `"test-proj-2"` | Exact-case second call succeeds idempotently (`idempotentHint: true`); `"TEST-PROJ"` and duplicate `project_number` return `CONFLICT` (`code: "CONFLICT"`). Clean up `"test-proj"` with `delete_project`. |',
      '| Invalid project update  | `update_project(name: "ghost")`                                                                                    | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "🛠️ AUTONOMOUS HEALING: Project not found: \'ghost\'" }`          |',
      '| Boundary & path checks  | `register_project` / `update_project` with `"/tmp/test-proj"` (outside `ALLOWED_IO_ROOTS`), `"relative/path"`, `".."`, `"C:\\\\Windows\\\\System32"`, `project_number: 0` / `"abc"`, `audit_matchers: { "code-quality": ["src/"] }` (Big Four override) or `{ "doc-audit": ["../etc"] }` (traversal), or blank/`"*"`/control-char/`>255`-char `name` | Structured `VALIDATION_ERROR` across `register_project`, `update_project`, `get_project`, and `delete_project`           |',
      '| Strict unknown keys     | `register_project` / `list_projects` / `get_project` / `update_project` / `delete_project` with `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `register_project` registers `"test-proj"` inside `ALLOWED_IO_ROOTS` and returns `{ success: true, project: { name, path, ... } }` (without hallucinated `workspace_id`).',
      '- `list_projects` includes `"test-proj"` while registered and matches the exact baseline after `delete_project` cleanup.',
      '- `get_project` retrieves `"test-proj"` by `name` or `project_number`, rejects mismatched `name` + `project_number` (`VALIDATION_ERROR`), and returns `RESOURCE_NOT_FOUND` after deletion.',
      '- `update_project` renames/updates registered projects cleanly and returns `RESOURCE_NOT_FOUND` for missing targets (`"ghost"`).',
      '- Exact-case duplicate `register_project` succeeds idempotently while case-insensitive name collisions and duplicate `project_number` values reject with `CONFLICT`.',
      '- Path traversal, system directories, out-of-root paths (such as `/tmp/test-proj` when excluded by `ALLOWED_IO_ROOTS`), blank/control-char/over-length names, invalid `project_number`, and `.strict()` unknown keys reject with structured `VALIDATION_ERROR`.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 8: Project Admin Tools[\s\S]*$/, projectAdminBody);
  }
  if (file === 'test-tool-group-admin-part1.md') {
    const adminPart1Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Disposable Entries (`delete_entry`)**: Create a disposable entry (`workspace_id: "test-ws"`, `project_number: 999`) for soft-delete and Soft Delete Integrity testing so `S1–S17` seed fixtures remain intact, and permanently delete it afterward (`delete_entry(..., permanent: true)`).',
      '> - **Disk Registry & `ALLOWED_IO_ROOTS` (`delete_project`)**: `register_project` and `delete_project` mutate the disk project registry regardless of `use_test_db: true`. Record baseline `list_projects` first, register only a throwaway project using an `ALLOWED_IO_ROOTS`-valid path (`<allowed_root>/test-proj`), run `delete_project`, and confirm `list_projects` matches the exact baseline afterward.',
      '> - **IDE / `PreToolUse` Pre-Validation**: Client JSON Schema validation blocks `delete_project({ name: 123 })` (`DeleteProjectSchemaMcp.name` is `string`) and `PreToolUse` blocks `delete_entry({})` lacking `workspace_id`; test `delete_entry({ workspace_id: "test-ws" })` directly and verify raw MCP `{}` and non-string type-mismatch handling via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, and `tests/unit/config-and-project-tools.test.ts`.',
      '',
      '| Tool             | Happy Path                                              | Domain Error Test                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                            |',
      '| ---------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |',
      '| `delete_entry`   | Soft delete disposable entry (`workspace_id: "test-ws"`) | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), mismatched `project_number` (`RESOURCE_NOT_FOUND`), blank `workspace_id` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `delete_entry({ workspace_id: "test-ws" })`) | `entry_id: "abc"` (`VALIDATION_ERROR`)                                       |',
      '| `delete_project` | Delete throwaway proj (after baseline snapshot)         | `name: "nonexistent-proj-999"` (`RESOURCE_NOT_FOUND`), `"   "` / `"*"` / control chars (`VALIDATION_ERROR`)         | `VALIDATION_ERROR` (`delete_project({})`)                                | `name: 123` (client-blocked; `VALIDATION_ERROR` over raw MCP / `stdio-transport`) |',
      '| `list_projects`  | List registered projects                                | N/A                                                                                                                 | Should succeed (defaults)                                                | `unknown_key: "abc"` (`VALIDATION_ERROR`)                                    |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Soft Delete Permanence & Concurrency (`delete_entry`)**: Verify mismatched `expected_version` returns `CONCURRENCY_ERROR`, soft-deleted entries reject a repeat `permanent: false` call with `RESOURCE_NOT_FOUND`, and `permanent: true` removes soft-deleted entries permanently.',
      '- **Forbidden Project Keys & Baseline Restoration (`delete_project`, `list_projects`)**: Verify `delete_project` rejects `"   "`, `"*"`, control characters, and `.strict()` unknown keys with `VALIDATION_ERROR`, and confirm `list_projects` matches the exact pre-test baseline (`projects`, `items`, `data`) after throwaway cleanup.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                  | Action                                                                                          | Verification                                                                                                                                                 |',
      '| --------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |',
      '| Soft Delete Integrity | Soft-delete disposable entry via `delete_entry`, check standard/deleted views, then `permanent: true` | Hidden from `get_entry_by_id` (`RESOURCE_NOT_FOUND`), `get_recent_entries`, `search_entries`, and `semantic_search`; visible in `list_deleted_entries`; removed on `permanent: true`. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Administrative mutations (`delete_entry`, `delete_project`) return structured `RESOURCE_NOT_FOUND` for non-existent targets and `VALIDATION_ERROR` for empty, forbidden, or type-mismatched inputs without raw `-32602` leakage.',
      '- Soft-deleted entries are hidden from standard read/search/vector views (`get_entry_by_id`, `get_recent_entries`, `search_entries`, `semantic_search`) and disposable test entries are cleaned up via `permanent: true`.',
      '- `list_projects` succeeds with defaults, rejects `.strict()` unknown keys (`VALIDATION_ERROR`), and matches the exact pre-test baseline after throwaway `delete_project` cleanup.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, adminPart1Body);
  }
  if (file === 'test-team-analytics.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team analytics, cross-project insights, collaboration metrics, and team/insights resources (`team_get_statistics`, `team_get_cross_project_insights`, `team_get_collaboration_matrix`, `memory://team/*`, `memory://insights/*`), plus strict schema and scope boundary validation.'
    );
    const teamAnalyticsBody = [
      '### 14.8 Team Analytics',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` alongside `workspace_id: "test-ws"` and `project_number: 999` on EVERY live Direct MCP call (`team_get_statistics`, `team_get_cross_project_insights`, `team_get_collaboration_matrix`) so `mj-production.db` and `memory-journal-team.db` stay untouched and queries target `S15–S17` (`alice`, `bob`) rather than redirecting to `"memory-journal-mcp"` / project `5` when `projectRegistry` is active.',
      '> - **Resource Read Isolation**: `read_resource` (`memory://team/recent`, `memory://team/statistics`, `memory://insights/digest`, `memory://insights/team-collaboration`) ignores `use_test_db` and reads primary DBs; treat live resource reads as read-only URI/shape/telemetry checks and verify seeded `"alice"`/`"bob"` resource enrichment and cross-author link collaboration metrics via `tests/handlers/team-analytics.test.ts`, `tests/handlers/insights-resources.test.ts`, and `tests/handlers/resource-prompt-branches.test.ts`.',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `start_date: 123`, `min_entries: true`, `limit: true`, `period: 123`, `group_by: 123`) blocked before transport are verified via `tests/handlers/team-analytics.test.ts` and `tests/e2e/stdio-transport.spec.ts`.',
      '',
      '| Test             | Command/Action                                                                                     | Expected Result                                                                    |',
      '| ---------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |',
      '| Default stats    | `team_get_statistics(workspace_id: "test-ws", project_number: 999, use_test_db: true)`             | `totalEntries`, `entriesByType`, `entriesByPeriod`, `authors` array                |',
      '| Group by month   | `team_get_statistics(workspace_id: "test-ws", project_number: 999, group_by: "month", use_test_db: true)` | `entriesByPeriod` periods grouped by month (`YYYY-MM`)                             |',
      '| Group by day     | `team_get_statistics(workspace_id: "test-ws", project_number: 999, group_by: "day", use_test_db: true)` | `entriesByPeriod` periods grouped by day (`YYYY-MM-DD`)                            |',
      '| Author breakdown | Inspect `authors` field                                                                            | Array of `{ author, count }` including `"alice"` and `"bob"` from S15–S17          |',
      '',
      '### 14.10 Team Cross-Project Insights',
      '',
      '| Test                 | Command/Action                                                                                                                               | Expected Result                                                                                  |',
      '| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |',
      '| Default insights     | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                           | `project_count ≥ 1`, project `999` with `entry_count ≥ 3`, `top_tags` and `time_distribution`    |',
      '| Insights with dates  | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", use_test_db: true)` (plus empty window `2026-01-01`..`2026-03-01` or `2099-01-01`..`2099-12-31`) | Date-filtered — project `999` visible within active window; empty window yields `project_count: 0`, `projects: []` |',
      '| Insights min_entries | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 1, use_test_db: true)` (and `"1"` string coercion) | Same or more projects than default (`min_entries: 3`)                                            |',
      '| Empty result         | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 9999, use_test_db: true)`                        | `project_count: 0`, `total_entries: 0`, `projects: []`, `inactive_projects: []`, `time_distribution: []`, `message` present |',
      '',
      '### 14.14 Team Resources',
      '',
      '| Test             | URI                        | Expected Result                                                                                                          |',
      '| ---------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Recent entries   | `memory://team/recent`     | JSON with `entries` (author-enriched), `count`, `source: "team"` (live primary DB shape check + isolated DB test)        |',
      '| Statistics       | `memory://team/statistics` | `configured: true`, `totalEntries`, `authors` array, `source: "team"` (live primary DB shape check + isolated DB test)   |',
      '| Author breakdown | `memory://team/statistics` | `authors` contains `{ author: "<name>", count: N }` for each contributor (verified on seeded DB in `team-analytics.test.ts`) |',
      '',
      '### 14.15 Insights & Team Collaboration Metrics',
      '',
      '| Test                 | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| -------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Matrix structure     | `team_get_collaboration_matrix(workspace_id: "test-ws", project_number: 999, use_test_db: true)` (plus `period: "week"` / `"quarter"`) | `totalAuthors`, `totalEntries`, `authorActivity`, `crossAuthorLinks`, and `impactFactor` arrays present                  |',
      '| Matrix author        | Inspect `team_get_collaboration_matrix` result                                                                     | Authors `"alice"` and `"bob"` (from S15–S17) exist in `authorActivity` (`crossAuthorLinks`/`impactFactor` verified in `team-analytics.test.ts`) |',
      '| Digest resource      | Read `memory://insights/digest`                                                                                    | Either `{ success: true, snapshot, source }` JSON or graceful `"No digest available for the current workspace."` error   |',
      '| Team collab resource | Read `memory://insights/team-collaboration`                                                                        | `{ success: true, matrix: { totalAuthors, totalEntries, authorActivity, crossAuthorLinks, impactFactor } }`              |',
      '',
      '### 14.16 Strict Schema & Boundary Validation',
      '',
      '| Test                                  | Command/Action                                                                                                                               | Expected Result                                                                                                  |',
      '| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |',
      '| Blank, wildcard & registry scope      | Pass `workspace_id: ""` / `"   "`, `workspace_id: "*"` / `"default"` / `"test-ws"` without `project_number`, `workspace_id: "memory-journal-mcp", project_number: 999`, `workspace_id: "test-ws", project_number: 5`, and `project_number: 0` / `-1` / `1.5` / `"01"` / `"abc"` / `""` across all 3 tools | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation) |',
      '| Strict keys, bounds, dates & aliases  | Pass `unknown_key_xyz: 123` and `query: "x"` on all 3 tools; `group_by: "invalid"`, `group_by: "day", period: "month"`, `timeframe: ""` on `team_get_statistics`; `min_entries: 0`/`-1`/`1.5`/`"abc"`, `limit: 0`/`501`, `start_date: ""`/`"2026-02-30"`, inverted dates on `team_get_cross_project_insights`; `period: "invalid"`, `limit: 0`/`101`/`1.5`/`"abc"` on `team_get_collaboration_matrix` | Every invalid call returns structured `VALIDATION_ERROR` (never raw `-32602`); valid `session_id`, string coercions (`"999"`, `"1"`, `"10"`), and `team_get_statistics` `daily`/`timeframe` heal cleanly |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `team_get_statistics` returns `totalEntries`, `entriesByType`, `entriesByPeriod` (`day`/`week`/`month`), and `authors` breakdown including `"alice"` and `"bob"` in `"test-ws"` / project `999` (`use_test_db: true`).',
      '- `team_get_cross_project_insights` returns `project_count ≥ 1` with `entry_count ≥ 3`, `top_tags`, and `time_distribution`, enforces `start_date`/`end_date` & `min_entries >= 1`, and returns complete empty schema fields (`projects: []`, `message`) when empty.',
      '- `team_get_collaboration_matrix` returns `authorActivity`, `crossAuthorLinks`, and `impactFactor` for `"alice"` and `"bob"`, supports `week`/`month`/`quarter` & `session_id`, and `memory://team/*` + `memory://insights/*` resources return compliant payloads.',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, `.describe()` coverage, numeric bounds, calendar date validation, and per-project tenant isolation reject invalid inputs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 14\.8 Team Analytics[\s\S]*$/, teamAnalyticsBody);
  }
  if (file === 'test-team-crud.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team entry creation, read, search, cross-team search, and batch operations (`team_create_entry`, `team_batch_create_entries`, `team_batch_update_entries`, `team_batch_delete_entries`, `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, `team_search_by_date_range`), plus strict schema and scope boundary validation.'
    );
    const teamCrudBody = [
      '## Phase 14A: Team CRUD & Search',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` alongside `workspace_id: "test-ws"` and `project_number: 999` on EVERY live Direct MCP call (`team_create_entry`, `team_batch_create_entries`, `team_batch_update_entries`, `team_batch_delete_entries`, `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, `team_search_by_date_range`) so `mj-production.db` and `memory-journal-team.db` stay untouched, `S11`/`S12`/`S15–S17` seed fixtures remain isolated in `"test-ws"` / `999`, and all disposable entries created during 14.1–14.3 are permanently deleted afterward via `team_batch_delete_entries(..., permanent: true)` (leaving `S11`, `S12`, `S15–S17` and baseline `8` team tags in `"test-ws"` intact).',
      '> - **Registered Repo `issueUrl` Resolution**: Because unregistered `"test-ws"` (`project_number: 999`) deliberately blocks CWD GitHub URL auto-population (`issueUrl: null`), run the `With issue linking` check against registered repo `workspace_id: "memory-journal-mcp", project_number: 5, issue_number: 1, use_test_db: true` and permanently delete that disposable entry afterward (`team_batch_delete_entries(workspace_id: "memory-journal-mcp", project_number: 5, entry_ids: [<id>], permanent: true, use_test_db: true)`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `content: 123`, `query: 123`, `workspace_id: 123`, `entries: "abc"`, `updates: "abc"`, `entry_ids: "abc"`, `start_date: 123`) blocked before transport are verified via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/handlers/team-core.test.ts`, `tests/handlers/team-search.test.ts`, `tests/handlers/team-admin-batch.test.ts`, and `tests/handlers/cross-team-search.test.ts`.',
      '',
      '### 14.1 Team Entry Creation',
      '',
      '| Test               | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Basic create       | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "Team test entry", use_test_db: true)`   | `success: true`, `entry` with `author` field auto-populated                                                              |',
      '| Explicit author    | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", author: "TestBot", use_test_db: true)` | `author: "TestBot"` in response                                                                                          |',
      '| With tags          | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", tags: ["team-test"], use_test_db: true)` | Entry created with tags (`["team-test"]`)                                                                                |',
      '| With issue linking | `team_create_entry(workspace_id: "memory-journal-mcp", project_number: 5, content: "...", issue_number: 1, use_test_db: true)` | `issueUrl` auto-populated from registered repo info (unregistered `"test-ws"`/`999` keeps `issueUrl: null`; clean up afterward) |',
      '| With entry type    | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "project_decision", use_test_db: true)` | `entryType: "project_decision"` set correctly                                                                            |',
      '| Invalid type       | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "invalid", use_test_db: true)` | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |',
      '',
      '### 14.2 Team Batch Operations',
      '',
      '| Test              | Command/Action                                                                                                                            | Expected Result                                                                              |',
      '| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |',
      '| Team Batch Create | `team_batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [{ content: "T1" }, { content: "T2" }], use_test_db: true)` | `success: true`, `count: 2`, returns `entries` array with new entry `id` and `author` fields |',
      '| Team Batch Limit  | `team_batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [51 items], use_test_db: true)`                         | Structured error: `{ success: false, code: "VALIDATION_ERROR", error: "..." }`               |',
      '| Team Batch Update | `team_batch_update_entries(workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: <id1>, content: "U1" }], use_test_db: true)` | `success: true`, `count: 1`, and `updated` array of updated entry objects                    |',
      '| Team Batch Delete | `team_batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, <id2>], use_test_db: true)`                   | `success: true`, `count: 2`, `deleted: [<id1>, <id2>]`, `permanent: false` (clean up all disposable entries at wrap-up with `permanent: true`) |',
      '',
      '### 14.3 Team Read Tools',
      '',
      '| Test                  | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| --------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Get recent            | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 5, use_test_db: true)`                       | `entries` array (each with `author`, `source: "team"`), `count`                                                          |',
      '| Default limit         | `team_get_recent(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                 | Returns up to 10 entries (default)                                                                                       |',
      '| Get recent pag. pg 1  | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 2, use_test_db: true)`                       | Returns 2 entries and a non-empty `next_cursor`                                                                          |',
      '| Get recent pag. pg 2  | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 2, cursor: "<next_cursor>", use_test_db: true)` | Returns next page of entries sequentially without overlap                                                                |',
      '| Search by text        | `team_search(workspace_id: "test-ws", project_number: 999, query: "team test", max_content_bytes: 200, use_test_db: true)` | Matching entries with `author` field (content bounded to `<= 200` UTF-8 bytes when truncated)                            |',
      '| Search (archived off) | Archive one disposable entry via `team_batch_update_entries(..., is_archived: true)`, then `team_search(workspace_id: "test-ws", project_number: 999, query: "test", include_archived: false, limit: 50, use_test_db: true)` | Excludes archived team entries from results                                                                              |',
      '| Search (archived on)  | `team_search(workspace_id: "test-ws", project_number: 999, query: "test", include_archived: true, limit: 50, use_test_db: true)` | Includes archived team entries in results                                                                                |',
      '| Search by tags        | `team_search(workspace_id: "test-ws", project_number: 999, tags: ["team-test"], use_test_db: true)`                | Tag-filtered results                                                                                                     |',
      '| Combined search       | `team_search(workspace_id: "test-ws", project_number: 999, query: "test", tags: ["team-test"], use_test_db: true)` | Text + tag filtered results                                                                                              |',
      '| Fuzzy / auto-correct  | `team_search(workspace_id: "test-ws", project_number: 999, query: "architeqture", fuzzy_match: true, auto_correct: true, use_test_db: true)` | Returns `correctedQuery: "architecture"` with S11 hits (`team_search` is FTS5/LIKE-only; semantic vector search uses `team_semantic_search`) |',
      '| Sort by importance    | `team_search(workspace_id: "test-ws", project_number: 999, query: "standup", sort_by: "importance", limit: 5, use_test_db: true)` | Matching entries sorted by `importanceScore` descending                                                                  |',
      '| No query/tags         | `team_search(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                     | Returns recent entries (fallback to `getRecent`)                                                                         |',
      '| Missing project no.   | `team_search(query: "test", use_test_db: true)`                                                                    | `{ success: false, code: "VALIDATION_ERROR" }`                                                                           |',
      '| Cross-team search     | `cross_team_search(workspace_id: "test-ws", project_number: 999, query: "test", max_content_bytes: 200, use_test_db: true)` | Searches all configured team DBs (`searched_dbs`), returns entries tagged with `team_db` (`<= 200` UTF-8 bytes)          |',
      '| Cross-team labels     | `cross_team_search(workspace_id: "test-ws", project_number: 999, query: "test", team_dbs: ["primary"], use_test_db: true)` | Restricts cross-team search to `searched_dbs: ["primary"]`                                                               |',
      '',
      '### 14.4 Team Entry Detail',
      '',
      '| Test             | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Get by ID        | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: <team_entry_id>, use_test_db: true)` | `success: true`, `entry` with `author`, optional `relationships`                                                         |',
      '| With importance  | Inspect response                                                                                                   | `importance` object with `score` (0.0-1.0) and `breakdown`                                                               |',
      '| No relationships | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: <id>, include_relationships: false, use_test_db: true)` | Response omits `relationships` array                                                                                     |',
      '| Nonexistent ID   | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`          | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                                         |',
      '',
      '### 14.5 Team Tags',
      '',
      '| Test       | Command/Action                                                                         | Expected Result                                                                                                          |',
      '| ---------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |',
      '| List tags  | `team_list_tags(workspace_id: "test-ws", project_number: 999, use_test_db: true)`      | `tags` array with `{ name, count }` per tag (omitting `project_number` when `projectRegistry` is active returns `VALIDATION_ERROR`) |',
      '| Tag counts | Inspect response                                                                       | Counts match active entries created with those tags (baseline 8 tags from S11, S12, S15–S17 plus disposable tags pre-cleanup) |',
      '',
      '### 14.6 Team Date Range Search',
      '',
      '| Test             | Command/Action                                                                                                     | Expected Result                                      |',
      '| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |',
      '| Basic date range | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", use_test_db: true)` | Returns `entries` array with `author` field, `count` |',
      '| With type        | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", entry_type: "standup", use_test_db: true)` | Only `standup` entries returned                      |',
      '| With tags filter | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", tags: ["standup"], use_test_db: true)` | Only entries with `standup` tag                      |',
      '| Invalid date     | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "Jan 1", end_date: "Jan 31", use_test_db: true)` | Structured error with YYYY-MM-DD hint                |',
      '',
      '### 14.7 Strict Schema & Boundary Validation',
      '',
      '| Test                      | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Empty, blank & strict keys | Pass `content: ""` (`team_create_entry`), `entries: []` (`team_batch_create_entries`), `updates: []` (`team_batch_update_entries`), `entry_ids: []` (`team_batch_delete_entries`), `query: "   "` / omitted `project_number` (`cross_team_search`), omitted `project_number` (`team_list_tags`), and `unknown_key_xyz: 123` across tools | Structured `VALIDATION_ERROR` (never raw `-32602`)                                                                       |',
      '| Bounds, dates & coercion  | Pass `limit: 0`/`501`/`"abc"`, `max_content_bytes: 10`/`150001` (`team_search` & `cross_team_search`), conflicting `cursor` + `offset` (`team_get_recent`), `entry_id: 0`/`"abc"` (`team_get_entry_by_id`), `impact_score: 1.5` & mismatched `project_number: 5` on `"test-ws"` (`team_create_entry`), `team_dbs: ["nonexistent"]` (`cross_team_search`), `start_date: "2026-02-30"` & inverted `start_date > end_date` (`team_search_by_date_range`), and missing batch ID `999999` (`AGGREGATE_ERROR`) | Structured `VALIDATION_ERROR` / `AGGREGATE_ERROR`; string numeric coercion works cleanly and `agentHealing` heals invalid `entry_type` unless `--no-agent-healing` is set |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `team_create_entry` populates `author` (auto and explicit), tags, `entryType`, `issueUrl` (on registered `memory-journal-mcp` / project `5`), and heals `entry_type: "invalid"` to `"other"` + `["invalid"]` under default `agentHealing`.',
      '- `team_batch_create_entries`, `team_batch_update_entries`, and `team_batch_delete_entries` enforce `MAX_BATCH_SIZE` (`<= 50`), update/soft-delete atomically, report partial missing targets with `AGGREGATE_ERROR`, and permanently clean up all disposable test entries (`permanent: true`).',
      '- `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, and `team_search_by_date_range` enforce `project_number: 999` isolation in `"test-ws"` (`use_test_db: true`), support cursor pagination, `include_archived`, `fuzzy_match`/`auto_correct`, `sort_by`, and `team_db` labels, and preserve `S11`/`S12`/`S15–S17` and baseline `8` tags.',
      '- Strict mode (`.strict()`), numeric bounds, calendar date validation, and scope checks return structured `VALIDATION_ERROR` / `RESOURCE_NOT_FOUND` without raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 14A: Team CRUD & Search[\s\S]*$/, teamCrudBody);
  }
  return fixedContent;
}
