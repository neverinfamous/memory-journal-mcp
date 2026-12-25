# Re-Test memory-journal-mcp — Code Mode: Cross-Group Orchestration

Test cross-group orchestration: journal health dashboards, GitHub-journal coverage, tag analysis pipelines, relationship graph summaries, and full create→index→search pipelines.

**Scope:** 1 tool (`mj_execute_code`), Phase 23 — ~5 test cases simulating real agent workflows that span multiple API groups.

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

## Phase 23: Cross-Group Orchestration

> [!TIP]
> These tests simulate real agent workflows that span multiple API groups in a single Code Mode execution — the primary use case for token savings.

### 23.1 Journal Health Dashboard

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const stats = await mj.analytics.getStatistics({})
const recent = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 5 })
const tags = await mj.core.listTags({})
return {
  totalEntries: stats.totalEntries,
  recentTitles: recent.entries.map((e) => e.title || e.content?.substring(0, 50)),
  tagCount: tags.tags?.length ?? 0,
  healthStatus: stats.totalEntries > 0 ? 'healthy' : 'empty',
}
```

| Check          | Expected         |
| -------------- | ---------------- |
| `totalEntries` | Number > 0       |
| `recentTitles` | Array of strings |
| `tagCount`     | Number ≥ 0       |
| `healthStatus` | `"healthy"`      |

### 23.2 GitHub-Journal Coverage Report

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const issues = await mj.github.getGithubIssues({ repo: 'memory-journal-mcp', limit: 3 })
const results = []
for (const issue of (issues.issues || []).slice(0, 2)) {
  const entries = await mj.search.searchEntries({
    workspace_id: "test-ws",
    query: `#${issue.number}`,
    limit: 3,
  })
  results.push({
    issue: `#${issue.number}: ${issue.title}`,
    linkedEntries: entries.entries.length,
  })
}
return { issueCount: issues.issues?.length ?? 0, coverage: results }
```

| Check        | Expected                                        |
| ------------ | ----------------------------------------------- |
| `issueCount` | Number ≥ 0                                      |
| `coverage`   | Array with `issue` and `linkedEntries` per item |

### 23.3 Tag Analysis Pipeline

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const tagList = await mj.core.listTags({})
const topTags = (tagList.tags || []).sort((a, b) => b.count - a.count).slice(0, 3)
const report = []
for (const tag of topTags) {
  const entries = await mj.search.searchEntries({ workspace_id: "test-ws", query: tag.name, limit: 2 })
  report.push({ tag: tag.name, count: tag.count, sampleEntries: entries.entries.length })
}
return { analyzedTags: report.length, report }
```

| Check          | Expected                                            |
| -------------- | --------------------------------------------------- |
| `analyzedTags` | Number ≥ 0                                          |
| `report`       | Array with `tag`, `count`, `sampleEntries` per item |

### 23.4 Relationship Graph Summary

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const recent = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 5 })
const withRelationships = []
for (const entry of recent.entries.slice(0, 3)) {
  const detail = await mj.core.getEntryById({ entry_id: entry.id })
  const relCount = detail.relationships?.length ?? 0
  if (relCount > 0) {
    withRelationships.push({ id: entry.id, relationships: relCount })
  }
}
return { checked: Math.min(recent.entries.length, 3), withRelationships }
```

| Check               | Expected                                       |
| ------------------- | ---------------------------------------------- |
| `checked`           | Number (1-3)                                   |
| `withRelationships` | Array (may be empty if no relationships exist) |

### 23.5 Full Pipeline: Create → Index → Search

> [!CAUTION]
> This test creates a real entry and modifies the vector index.

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const entry = await mj.core.createEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'Code Mode pipeline test: semantic indexing verification ZQJKM',
  tags: ['codemode-pipeline-test'],
  entry_type: 'technical_note',
})
await mj.admin.addToVectorIndex({ entry_id: entry.entry.id })
const found = await mj.search.semanticSearch({
  query: 'semantic indexing verification',
  limit: 5,
})
const match = found.entries?.some((e) => e.id === entry.entry.id)
return {
  createdId: entry.entry.id,
  indexed: true,
  foundInSemantic: match,
  totalResults: found.entries?.length ?? 0,
}
```

| Check             | Expected                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `createdId`       | Number                                                                                                |
| `foundInSemantic` | `true` or `false` — may be `false` due to vector indexing latency within a single Code Mode execution |
| `totalResults`    | ≥ 1                                                                                                   |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Journal health dashboard aggregates stats + recent + tags correctly
- GitHub-journal coverage report iterates issues and searches entries
- Tag analysis pipeline processes multiple tags with search per tag
- Relationship graph summary checks entries for relationship counts
- Full pipeline (create → index → semantic search) completes end-to-end
