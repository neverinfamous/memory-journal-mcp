# Re-Test memory-journal-mcp — Code Mode: Hallucination Smoothing

Test the Code Mode Sandbox resilience, hallucination-smoothing parameter/method aliases, cross-group constructor wiring, and API discovery features.

**Scope:** 1 tool (`mj_execute_code`), Phase 31 (Part 2) — ~15 test cases covering `PARAM_ALIASES`, `METHOD_ALIASES`, Sandbox built-ins, and `context` handling.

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

## Phase 31: Hallucination Smoothing & Sandbox Resilience

### 31.3 Cross-Group Constructor Wiring

Test that tools technically defined in one group (e.g. `semantic` or `admin`) but logically related to `core` can be called from `mj.core`.

```javascript
// Test code:

// mj.core.semanticSearch -> mj.search.semanticSearch
const semantic = await mj.core.semanticSearch({ workspace_id: "test-ws", query: 'test' })

// mj.core.vectorStats -> mj.search.getVectorIndexStats
const vStats = await mj.core.vectorStats({})

// mj.core.searchAuditLog -> mj.admin.searchAuditLog
const audit = await mj.core.searchAuditLog({ limit: 1 })

// mj.core.listDeletedEntries -> mj.search.listDeletedEntries
const deleted = await mj.core.listDeletedEntries({ workspace_id: "test-ws" })

return {
  semanticSuccess: semantic.success,
  vStatsSuccess: vStats.success,
  auditSuccess: audit.success,
  deletedSuccess: deleted.success
}
```

| Check             | Expected |
| ----------------- | -------- |
| `semanticSuccess` | `true`   |
| `vStatsSuccess`   | `true`   |
| `auditSuccess`    | `true`   |
| `deletedSuccess`  | `true`   |

### 31.4 Sandbox Built-ins & Resilience

Test `context`, globals (`sleep`, `getConfig`), error mapping, and proxy behavior.

```javascript
// Test code:

// 1. Template literal auto-return (no 'return' keyword)
const templateTest = `Auto return template: ${1 + 1}`

// Execute a nested block to test
const result = await (async () => {
  // 2. sleep() / setTimeout globals
  await sleep(10)
  await new Promise(r => setTimeout(r, 10))
  
  // 3. getConfig()
  const cfg = await getConfig()
  
  // 4. readResource URI handler (known top-level URI delegates; mj.core.readResource & unmapped URIs return structured guidance errors)
  const delegatedResource = await readResource('memory://recent')
  const coreResource = await mj.core.readResource('memory://recent')
  const unmappedResource = await readResource('memory://significant')
  const uriError =
    delegatedResource.success === true &&
    Array.isArray(delegatedResource.entries) &&
    coreResource.success === false &&
    coreResource.error.includes('mj.core.getRecentEntries') &&
    unmappedResource.success === false &&
    unmappedResource.error.includes('mj.search.searchEntries')
  
  // 5. Array proxy interception & hardened Code Mode array proxies
  // Use createEntry instead of searchEntries to correctly test Non-Array Proxy Error
  const createResult = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'x' })
  let proxyError = false
  try {
    createResult.forEach(item => console.log(item))
  } catch (e) {
    proxyError = e.message.includes('CodeMode Non-Array Proxy Error')
  }
  // cleanup the test entry
  await mj.admin.deleteEntry({ entry_id: createResult.id, permanent: true })
  
  // Newly hardened 'Code Mode' array proxies: test support for .length, [0], .indexOf, .includes, .map, .filter
  const listResult = await mj.search.searchEntries({ workspace_id: "test-ws", limit: 1 })
  let arrayProxiesHardened = false
  try {
    const len = listResult.length
    const item = listResult[0]
    const idx = listResult.indexOf ? listResult.indexOf(item) : -1
    const inc = listResult.includes ? listResult.includes(item) : false
    const mapRes = listResult.map ? listResult.map(x => x) : []
    const filRes = listResult.filter ? listResult.filter(x => true) : []
    arrayProxiesHardened = typeof len === 'number' && len > 0 && item != null && idx === 0 && inc === true && Array.isArray(mapRes) && Array.isArray(filRes)
  } catch (e) {
    arrayProxiesHardened = false
  }
  
  // 6. Context parameter
  // Call mj_execute_code explicitly with context="Large context string" before running this
  const hasContext = typeof context !== 'undefined'
  
  return {
    templateValue: templateTest,
    configHasDb: !!cfg.dbPath,
    uriErrorHandled: uriError,
    proxyErrorHandled: proxyError,
    arrayProxiesHardened: arrayProxiesHardened,
    contextAvailable: hasContext
  }
})()

return result
```

| Check                  | Expected |
| ---------------------- | -------- |
| `templateValue`        | `"Auto return template: 2"` |
| `configHasDb`          | `true`   |
| `uriErrorHandled`      | `true` (delegated known URI & structured guidance error on `mj.core.readResource` / unmapped URI) |
| `proxyErrorHandled`    | `true` (intercepted `.forEach`) |
| `arrayProxiesHardened` | `true` (supports `.length`, `[0]`, `.map`, etc.) |
| `contextAvailable`     | `true` (when passed via outer schema) |
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Parameter aliases map successfully (`sort` → `sort_by`, `version` → `expected_version`, `search`/`q` → `query`, `text`/`message` → `content`, `confidence` → `trust_score`, `filename` → `source_dir`)
- Method aliases map successfully (`mj.admin.updateConfiguration`, `mj.core.getEntryHistory`, `mj.team.teamUpdateMemberRole`, `mj.team.teamListAuthorAliases`, `mj.search.searchEntries`)
- Cross-group constructor wiring works (`mj.search.semanticSearch`, `mj.search.getVectorIndexStats`, `mj.admin.searchAuditLog`, `mj.search.listDeletedEntries`)
- `sleep()` and `setTimeout` globals exist and resolve in Sandbox
- `await getConfig()` returns server configuration inside Sandbox
- `readResource("memory://...")` delegates known top-level URIs and returns a structured guidance error pointing to tools for `mj.core.readResource` / unmapped URIs
- Calling `.forEach()` on a tool response object throws a specific `CodeMode Non-Array Proxy Error`
- Newly hardened array proxies support `.length`, `[0]`, `.indexOf`, `.includes`, `.map`, and `.filter` natively
- The outer `context` parameter value is accessible inside the Sandbox via the `context` variable
- Multi-line template literals automatically return without a `return` statement
