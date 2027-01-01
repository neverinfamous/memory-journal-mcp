# Re-Test memory-journal-mcp — Code Mode: Payload Optimization

Test all 4 payload optimization features via Code Mode: Kanban throttling (`summary_only`, `item_limit`), body truncation (`truncate_body`, `include_comments`), `MAX_QUERY_LIMIT` enforcement (with keyset cursors), and Code Mode result size cap.

**Scope:** 1 tool (`mj_execute_code`), Phase 30 (Part 2) — ~4 test scripts covering all payload optimization features via Code Mode.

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

## Phase 30: Payload Optimization via Code Mode

### 30.3 MAX_QUERY_LIMIT & Cursor Pagination

```javascript
// Test code (Execute with mj_execute_code):
const failures = []

// At limit — should accept
const atLimit = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 500 })
if (atLimit.success === false) failures.push('limit 500 rejected: ' + atLimit.error)

// Over limit — should reject
const overLimit = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 501 })
if (overLimit.success !== false) failures.push('limit 501 should be rejected')

// GitHub issues over limit
const issuesOver101 = await mj.github.getGithubIssues({ limit: 101 })
if (issuesOver101.success !== false) failures.push('github issues limit 101 should be rejected')
const issuesOver = await mj.github.getGithubIssues({ limit: 501 })
if (issuesOver.success !== false) failures.push('github issues limit 501 should be rejected')

// GitHub PRs over limit
const prsOver101 = await mj.github.getGithubPrs({ limit: 101 })
if (prsOver101.success !== false) failures.push('github PRs limit 101 should be rejected')
const prsOver = await mj.github.getGithubPrs({ limit: 501 })
if (prsOver.success !== false) failures.push('github PRs limit 501 should be rejected')

// Search over limit
const searchOver = await mj.search.searchEntries({ workspace_id: "test-ws", query: 'test', limit: 501 })
if (searchOver.success !== false) failures.push('search limit 501 should be rejected')

// max_content_bytes valid & boundary checks
const bytesValid = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1, max_content_bytes: 120 })
if (bytesValid.success === false) failures.push('max_content_bytes 120 rejected: ' + bytesValid.error)
const bytesLow = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1, max_content_bytes: 10 })
if (bytesLow.success !== false || bytesLow.code !== 'VALIDATION_ERROR') failures.push('max_content_bytes 10 should fail VALIDATION_ERROR')
const bytesHigh = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1, max_content_bytes: 150001 })
if (bytesHigh.success !== false || bytesHigh.code !== 'VALIDATION_ERROR') failures.push('max_content_bytes 150001 should fail VALIDATION_ERROR')

// Test cursor pagination
const cursorPage1 = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1 })
if (!cursorPage1.next_cursor) failures.push('cursorPage1 missing next_cursor')

if (cursorPage1.next_cursor) {
  const cursorPage2 = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1, cursor: cursorPage1.next_cursor })
  if (cursorPage1.entries[0]?.id === cursorPage2.entries?.[0]?.id) {
    failures.push('cursor pagination returned identical first item')
  }
}

return {
  failures,
  success: failures.length === 0,
  atLimitCount: atLimit.count ?? atLimit.entries?.length ?? 0,
}
```

| Check          | Expected           |
| -------------- | ------------------ |
| `success`      | `true`             |
| `failures`     | `[]` (empty array) |
| `atLimitCount` | ≥ 0                |

### 30.4 Result Size Cap

> [!CAUTION]
> These tests deliberately generate oversized payloads. The Code Mode sandbox enforces a 100KB result cap (configurable via `CODE_MODE_MAX_RESULT_SIZE`).

**Test 30.4a — Small result (under cap):**

```javascript
// Test code (Execute with mj_execute_code):
return { msg: 'small result', timestamp: Date.now() }
```

| Check           | Expected                |
| --------------- | ----------------------- |
| Result returned | Object with `msg` field |

**Test 30.4b — Oversized result (over cap):**

```javascript
// Test code (Execute with mj_execute_code):
return 'x'.repeat(120 * 1024)
```

| Check     | Expected                               |
| --------- | -------------------------------------- |
| `success` | `false`                                |
| `error`   | Contains "KB" and "aggregate" guidance |

**Test 30.4c — Boundary result (~50KB, under cap):**

```javascript
// Test code (Execute with mj_execute_code):
return 'z'.repeat(50 * 1024)
```

| Check           | Expected                         |
| --------------- | -------------------------------- |
| Result returned | 50KB string passes without error |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Kanban `summary_only` returns zero items per column with `itemCount` metadata
- Kanban `item_limit` truncates columns and sets `truncated: true`
- Zero `item_limit` behaves identically to `summary_only: true`
- Body truncation defaults to 800 chars with `bodyTruncated`/`bodyFullLength` metadata
- `include_comments: true` returns `comments` array and `commentCount`
- `MAX_QUERY_LIMIT` (`500`) enforced on core/search tools (`limit: 501`) and GitHub's `100` `per_page` cap enforced on GitHub list tools (`limit: 101` / `501`) with structured errors
- O(1) keyset cursor pagination successfully traverses distinct entries and returns `next_cursor`
- Code Mode 100KB cap produces structured error with "aggregate" guidance and KB sizes
- Results under 100KB pass through without error
- All test scripts return `{ success: true, failures: [] }`
