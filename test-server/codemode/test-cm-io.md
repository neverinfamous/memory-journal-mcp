# Re-Test memory-journal-mcp — Code Mode: IO & Markdown Interoperability

Test the unified IO namespace, testing both legacy `exportEntries` formats and the new filesystem-bound `.md` orchestration tools over Code Mode's `mj.io.*` binding.

**Scope:** 4 tools (`export_entries`, `export_markdown`, `import_markdown`, `import_external` inside Code Mode namespace `mj.io.*` via `mj_execute_code`), Phase 26 — covering IO and markdown interop.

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

## Phase 26: IO & Interoperability via Code Mode

### 26.1 Legacy Export

```javascript
// Test code:
const jsonExport = await mj.io.exportEntries({ format: 'json', limit: 5 })
const mdExport = await mj.io.exportEntries({ format: 'markdown', limit: 5 })
const tagExport = await mj.io.exportEntries({
  format: 'json',
  tags: ['architecture'],
  limit: 10,
})

return {
  jsonHasEntries: Array.isArray(jsonExport.entries),
  jsonCount: jsonExport.entries?.length ?? 0,
  jsonTruncatedFlag:
    typeof jsonExport.truncated === 'boolean' || jsonExport.truncated === undefined,
  mdHasContent: typeof mdExport.content === 'string',
  tagFiltered:
    tagExport.entries?.every(
      (e) => e.tags?.includes('architecture') || e.tags?.some((t) => t === 'architecture')
    ) ?? false,
}
```

| Check               | Expected                                      |
| ------------------- | --------------------------------------------- |
| `jsonHasEntries`    | `true`                                        |
| `jsonTruncatedFlag` | `true`                                        |
| `mdHasContent`      | `true`                                        |
| `tagFiltered`       | `true` (only entries with "architecture" tag) |

### 26.2 Markdown File Orchestration

```javascript
// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder afterward):
const MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_test_export'

// Export 5 entries to temporary directory
const exportResult = await mj.io.exportMarkdown({
  output_dir: MOCK_DIR,
  limit: 5,
})
if (!exportResult.success) return { success: false, error: exportResult.error }

// Run dry-run import on the sandbox folder
const importResult = await mj.io.importMarkdown({
  source_dir: MOCK_DIR,
  dry_run: true,
})
if (!importResult.success) return { success: false, error: importResult.error }

// Path Traversal Security
const traversal = await mj.io.exportMarkdown({
  output_dir: '../../../etc/shadow',
  limit: 1,
})

return {
  exportSuccess: exportResult.success,
  exportedCount: exportResult.exported_count ?? 0,
  validDir: exportResult.output_dir?.replace(/\\/g, '/') === MOCK_DIR,
  dryRunSuccess: importResult.success,
  isDryRun: importResult.dry_run === true,
  simulatedUpdates: typeof importResult.updated === 'number',
  traversalBlocked: traversal.success === false,
}
```

| Check              | Expected |
| ------------------ | -------- |
| `exportSuccess`    | `true`   |
| `exportedCount`    | `> 0`    |
| `validDir`         | `true`   |
| `dryRunSuccess`    | `true`   |
| `isDryRun`         | `true`   |
| `simulatedUpdates` | `true`   |
| `traversalBlocked` | `true`   |

### 26.3 External Imports (`importExternal`)

```javascript
// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute the same throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder after Phase 26.3):
const MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_test_export'

// Note: Test depends on some files existing in the mock dir
const externalResult = await mj.io.importExternal({
  source_dir: MOCK_DIR,
  source_format: 'notion',
  dry_run: true,
})
if (!externalResult.success) return { success: false, error: externalResult.error }

return {
  externalSuccess: externalResult.success,
  isDryRun: externalResult.dry_run === true,
  simulatedCreated: typeof externalResult.created === 'number',
}
```

| Check              | Expected |
| ------------------ | -------- |
| `externalSuccess`  | `true`   |
| `isDryRun`         | `true`   |
| `simulatedCreated` | `true`   |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `mj.io.exportEntries` handles the JSON size boundary efficiently without sandbox memory crashes.
- `mj.io.exportMarkdown` securely sanitizes output paths and rejects `../` traversal attempts.
- `mj.io.importMarkdown` successfully identifies `.md` files and provides simulated dry-run statistics.
- `mj.io.importExternal` gracefully parses external `.md` files with dry-run support.
- `exportMarkdown` cleanly halts and returns structured errors (`success: false`, `code: 'PATH_TRAVERSAL'`) when attempting dir traversal or lacking `ALLOWED_IO_ROOTS` permission.
