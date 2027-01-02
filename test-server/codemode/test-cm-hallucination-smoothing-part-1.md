# Re-Test memory-journal-mcp — Code Mode: Hallucination Smoothing

Test the Code Mode Sandbox resilience, hallucination-smoothing parameter/method aliases, cross-group constructor wiring, and API discovery features.

**Scope:** 1 tool (`mj_execute_code`), Phase 31 — ~15 test cases covering `PARAM_ALIASES`, `METHOD_ALIASES`, Sandbox built-ins, and `context` handling.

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

## Phase 31: Hallucination Smoothing & Sandbox Resilience

### 31.1 Parameter Aliases (PARAM_ALIASES)

Test that common agent hallucinations (`user`, `msg`, `severity`, `version`, `search`, etc.) map correctly to the true parameter names.

```javascript
// Test code:
// 1. sort -> sortBy
const listSort = await mj.team.teamSearch({
  workspace_id: "test-ws",
  project_number: 999,
  sort: 'priority'
})

// 2. version -> expectedVersion, text/message -> content
const entry = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, text: 'Alias entry' })
const updated = await mj.admin.updateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  id: entry.id,
  message: 'Updated alias',
  version: entry.version
})

// 3. search/q -> query, confidence -> trust_score
const searched = await mj.search.searchEntries({
  workspace_id: "test-ws",
  q: 'Alias'
})
const confEntry = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'Confidence alias', confidence: 0.9 })

// 4. filename -> source_dir (for io import)
let ioError = false;
const ioRes = await mj.io.importExternal({ workspace_id: "test-ws", filename: '/fake/dir' });
if (!ioRes.success && !ioRes.error.includes('source_dir')) {
  ioError = true; // Expect structured error but not validation error about missing source_dir
}

// Cleanup
await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry.id, permanent: true })
await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: confEntry.id, permanent: true })

return {
  listSortMapped: listSort.success && Array.isArray(listSort.entries),
  versionMapped: updated.success,
  searchMapped: searched.success && searched.count > 0,
  confidenceMapped: confEntry.success && confEntry.entry?.trustScore === 0.9,
  filenameMapped: ioError // If it threw, it passed validation
}
```

| Check                  | Expected |
| ---------------------- | -------- |
| `listSortMapped`       | `true`   |
| `versionMapped`        | `true`   |
| `searchMapped`         | `true`   |
| `confidenceMapped`     | `true`   |
| `filenameMapped`       | `true`   |

### 31.2 Method Aliases & read_query Wrapper

> [!NOTE]
> `mj.admin.config(...)` aliases to `update_configuration`, which requires `--codemode-internal-full-access` inside `mj_execute_code`: expect `success === true` when enabled, and structured `PERMISSION_DENIED` referencing `update_configuration` when disabled.

```javascript
// Test code:

// mj.admin.config -> updateConfiguration
const c1 = await mj.admin.config({ briefing_entries: 5 })
const c2 = await mj.admin.config({ briefing_entries: 10 })

// mj.core.history -> getEntryHistory
const entry = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'History test' })
await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry.id, content: 'History test updated' })
const history = await mj.core.history({ workspace_id: "test-ws", project_number: 999, entry_id: entry.id })

// Team Aliases
await mj.team.teamAddMember({ author: 'tester99', role: 'viewer' })
const role = await mj.team.setRole({ target_user: 'tester99', role: 'member' })
await mj.team.teamRemoveMember({ author: 'tester99' })
const aliases = await mj.team.aliases({})

// mj.search.readQuery / read_query -> searchEntries
const readQ1 = await mj.search.readQuery({ workspace_id: "test-ws", query: 'History test' })
const readQ2 = await mj.search.read_query({ workspace_id: "test-ws", query: 'History test' })

// Cleanup
await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry.id, permanent: true })

return {
  configAlias: (c1.success === true && c2.success === true) || (c1.code === 'PERMISSION_DENIED' && c2.code === 'PERMISSION_DENIED' && c1.error?.includes('update_configuration') === true && c2.error?.includes('update_configuration') === true),
  historyAlias: history.history?.length > 0,
  teamRoleAlias: role.success,
  teamAliasesAlias: aliases.success,
  readQueryAlias: readQ1.success,
  readQuerySnake: readQ2.success
}
```

| Check              | Expected |
| ------------------ | -------- |
| `configAlias`      | `true`   |
| `historyAlias`     | `true`   |
| `teamRoleAlias`    | `true`   |
| `teamAliasesAlias` | `true`   |
| `readQueryAlias`   | `true`   |
| `readQuerySnake`   | `true`   |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.
- See part 2 for remaining success criteria.
