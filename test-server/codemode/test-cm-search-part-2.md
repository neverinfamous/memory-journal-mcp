# Re-Test memory-journal-mcp — Code Mode: Search & Semantics

Test search, semantic search, date range, analytics, and vector index operations through the Code Mode `mj.*` API bridge.

**Scope:** 1 tool (`mj_execute_code`), Phase 21 (Part 2) — ~20 test cases covering FTS5, filters, semantic search, and analytics via Code Mode.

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

## Phase 21: Search & Semantics via Code Mode

> [!NOTE]
> To ensure deterministic test results, execute the following setup snippet to guarantee cases for FTS5 fallback and search filters:
>
> ```javascript
> await mj.core.createEntry({
>   workspace_id: "test-ws",
>   project_number: 999,
>   content: "This is a test's string with 100% coverage",
>   issue_number: 44,
>   pr_status: 'merged',
>   workflow_run_id: 12345,
>   is_personal: true,
> })
> ```

### 21.3 Cross-DB Search

```javascript
// Test code (pass project_number: 999 so active projectRegistry unlocks team DB merging):
const results = await mj.search.searchEntries({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'auth*',
  limit: 20,
})
const mirrored = await mj.search.searchEntries({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'architecture',
  limit: 20,
})
const sources = results.entries.map((e) => e.source)
return {
  totalResults: results.entries.length,
  hasPersonal: sources.includes('personal'),
  hasTeam: sources.includes('team'),
  mirroredResults: mirrored.entries.length,
  hasAlsoInTeam: mirrored.entries.some((e) => typeof e.alsoInTeam === 'number'),
}
```

| Check             | Expected                                                                              |
| ----------------- | ------------------------------------------------------------------------------------- |
| `totalResults`    | ≥ 2                                                                                   |
| `hasPersonal`     | `true` (S1, S8)                                                                       |
| `hasTeam`         | `true` (S12, S16 — non-mirrored team hits)                                            |
| `mirroredResults` | ≥ 2 (S1, S11)                                                                         |
| `hasAlsoInTeam`   | `true` (S11 `share_with_team: true` mirror collapses onto personal with `alsoInTeam`) |

### 21.4 Search by Date Range

```javascript
// Test code:
const basic = await mj.search.searchByDateRange({
  workspace_id: "test-ws",
  start_date: '2026-01-01',
  end_date: '2026-12-31',
})
const withType = await mj.search.searchByDateRange({
  workspace_id: "test-ws",
  start_date: '2026-01-01',
  end_date: '2026-12-31',
  entry_type: 'planning',
})
const withTags = await mj.search.searchByDateRange({
  workspace_id: "test-ws",
  start_date: '2026-01-01',
  end_date: '2026-12-31',
  tags: ['deploy'],
})
const withPersonal = await mj.search.searchByDateRange({
  workspace_id: "test-ws",
  start_date: '2026-01-01',
  end_date: '2026-12-31',
  is_personal: true,
})
const withProject = await mj.search.searchByDateRange({
  workspace_id: "test-ws",
  project_number: 999,
  start_date: '2026-01-01',
  end_date: '2026-12-31',
})
return {
  basicCount: basic.entries.length,
  typeCount: withType.entries.length,
  typeAllPlanning: withType.entries.every((e) => e.entryType === 'planning'),
  tagCount: withTags.entries.length,
  personalCount: withPersonal.entries.length,
  projectCount: withProject.entries.length,
}
```

| Check             | Expected                               |
| ----------------- | -------------------------------------- |
| `basicCount`      | ≥ 1                                    |
| `typeAllPlanning` | `true` (if any planning entries exist) |
| `tagCount`        | ≥ 1 (entries with "deploy" tag)        |
| `personalCount`   | ≥ 0                                    |
| `projectCount`    | ≥ 1 (entries linked to workspace test-ws / project 999, including team) |

### 21.5 Search by Date Range & Input — Error Paths

| Test                | Code                                                                                                                 | Expected Result                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Invalid date format | `return await mj.search.searchByDateRange({ workspace_id: "test-ws", start_date: "Jan 1", end_date: "Jan 31" });`          | `{ success: false, error: "..." }` with YYYY-MM-DD hint     |
| Inverted date range | `return await mj.search.searchByDateRange({ workspace_id: "test-ws", start_date: "2026-12-31", end_date: "2026-01-01" });` | `{ success: false, error: "..." }` start must be before end |
| Query too long      | `return await mj.search.searchEntries({ workspace_id: "test-ws", query: "a".repeat(300) });`                               | `{ success: false, error: "..." }` with Zod validation hint |
| `max_content_bytes` valid & bounds | `const ok = await mj.search.searchEntries({ workspace_id: "test-ws", max_content_bytes: 120 }); const low = await mj.search.searchEntries({ workspace_id: "test-ws", max_content_bytes: 10 }); const high = await mj.search.searchEntries({ workspace_id: "test-ws", max_content_bytes: 150001 }); return { ok: ok.success, lowErr: low.code, highErr: high.code };` | `ok: true`, `lowErr: "VALIDATION_ERROR"`, `highErr: "VALIDATION_ERROR"` |
| Recall feedback & reset | `const s = await mj.search.searchEntries({ workspace_id: "test-ws", project_number: 999, query: "auth*" }); const pid = s.entries.find((e) => e.source !== "team").id; const fb = await mj.search.recordSearchFeedback({ workspace_id: "test-ws", project_number: 999, entry_ids: [pid], useful: true, query_id: s.query_id }); const rs = await mj.search.recordSearchFeedback({ workspace_id: "test-ws", project_number: 999, entry_ids: [pid], reset: true }); return { qidLen: s.query_id.length, fbOk: fb.success, rsOk: rs.success };` | `qidLen: 16`, `fbOk: true`, `rsOk: true` |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- search_entries respects mode: 'fts' and mode: 'semantic' explicitly via Code Mode
- search_entries auto-mode correctly evaluates conversational RRF heuristic via Code Mode
- FTS correctly parses standard keyword/phrase syntax (OR, NOT, "phrases")
- FTS detects unsafe queries (like `test's`) and seamlessly drops to LIKE fallback without crashing
- Hybrid search utilizes RRF mode automatically when heuristics warrant it
- exact_match: true successfully maps to fuzzy_match: false resulting in exact matching
- exact_match: false successfully maps to fuzzy_match: true resulting in Levenshtein matching
- FTS5 phrase, prefix, boolean NOT, boolean OR all return correct results via Code Mode
- FTS5 LIKE fallback works for special characters (`test's`, `100%`)
- search_entries gracefully falls back to fuzzy Levenshtein matching via Code Mode when fuzzy_match is true and FTS yields zero results
- search_entries filters work: issue_number, pr_status, workflow_run_id, workspace_id, is_personal, tags, entry_type, start_date, end_date, anchor_path, exclude_invalidated_anchors, min_trust_score, validation_status, session_id
- mj_execute_code top-level session_id does NOT auto-filter inner searchEntries / teamSearch / crossTeamSearch calls (explicit session_id filter still narrows)
- search_entries supports compact, max_content_chars, max_content_bytes, include_neighbors (ranking causal > `implements` > `evolves_from` and non-`commit-narrative` peers first), universal include_highlights, and surfaces matchStrategy
- get_vector_index_stats returns available, itemCount, modelName, dimensions, and formatVersionStale
- Cross-DB search returns entries with source: 'personal' and source: 'team'
- search_by_date_range with filters (entry_type, tags, is_personal) works
- search_by_date_range rejects invalid date format with structured error
- search_by_date_range rejects inverted date range (start > end) with structured error
- search_entries rejects queries exceeding 250 characters with structured Zod error
- search_by_date_range filters by workspace_id
- semantic_search processes Related by ID (entry_id) lookups avoiding query strings
- semantic_search correctly filters results downstream using tags and is_personal
- semantic_search with custom threshold returns fewer results
- semantic_search quality gate hint shown even with hint_on_empty: false
- get_vector_index_stats returns available, itemCount, modelName, dimensions
- rebuild_vector_index and add_to_vector_index work via Code Mode
- get_statistics returns all 4 enhanced analytics metrics via Code Mode
- get_cross_project_insights returns schema-compliant response
- search_entries emits 16-hex query_id and record_search_feedback records/resets Personal DB recall feedback via Code Mode
> **Note**: When updating schemas or validation logic, please refer to the /zod skill for best practices on Standard Schema and Safe Parsing.
