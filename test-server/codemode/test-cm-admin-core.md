# Re-Test memory-journal-mcp — Code Mode: Admin Core

Test tag management, configuration, staleness, and pruning operations via Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 27.1, 27.5, 27.6 — ~7 test cases.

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

## Phase 27: Admin Core via Code Mode

### 27.1 Tag Management

```javascript
// Test code:
const tags = await mj.core.listTags({ workspace_id: "test-ws", project_number: 999 })
const hasEntries = tags.tags?.length > 0

// Create source tag for merge
await mj.core.createEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM4 merge test entry',
  tags: ['cm4-old-tag'],
})
const merged = await mj.admin.mergeTags({
  workspace_id: "test-ws",
  project_number: 999,
  source_tag: 'cm4-old-tag',
  target_tag: 'cm4-new-tag',
})
const afterMerge = await mj.core.listTags({ workspace_id: "test-ws", project_number: 999 })
const oldGone = !afterMerge.tags?.some((t) => t.name === 'cm4-old-tag')
const newExists = afterMerge.tags?.some((t) => t.name === 'cm4-new-tag')

// Error paths
const sameMerge = await mj.admin.mergeTags({
  workspace_id: "test-ws",
  project_number: 999,
  source_tag: 'cm4-new-tag',
  target_tag: 'cm4-new-tag',
})
const nonexistentMerge = await mj.admin.mergeTags({
  workspace_id: "test-ws",
  project_number: 999,
  source_tag: 'nonexistent-xyz-cm4',
  target_tag: 'test',
})

return {
  tagCount: tags.tags?.length ?? 0,
  mergeSuccess: merged.success,
  entriesUpdated: merged.entriesUpdated,
  oldTagGone: oldGone,
  newTagExists: newExists,
  sameTagError: sameMerge.success === false,
  nonexistentError: nonexistentMerge.success === false,
}
```

| Check              | Expected |
| ------------------ | -------- |
| `mergeSuccess`     | `true`   |
| `oldTagGone`       | `true`   |
| `newTagExists`     | `true`   |
| `sameTagError`     | `true`   |
| `nonexistentError` | `true`   |

### 27.5 Runtime Configuration

> [!NOTE]
> `mj.admin.updateConfiguration(...)` requires `--codemode-internal-full-access` inside `mj_execute_code`: expect `success === true` when enabled, and structured `PERMISSION_DENIED` referencing `update_configuration` when disabled.

```javascript
// Test code:
// Change config
const configChange = await mj.admin.updateConfiguration({
  briefing_entries: 3,
  briefing_graph: false
})

// Revert config
const revertChange = await mj.admin.updateConfiguration({
  briefing_entries: 10,
  briefing_graph: true
})

const fullAccessBlocked =
  configChange.code === "PERMISSION_DENIED" &&
  revertChange.code === "PERMISSION_DENIED" &&
  configChange.error?.includes("update_configuration") === true &&
  revertChange.error?.includes("update_configuration") === true
return {
  configChangeSuccess: configChange.success === true || fullAccessBlocked,
  configChangeKeys: (configChange.updated?.includes("briefing_entries") && configChange.updated?.includes("briefing_graph")) || fullAccessBlocked,
  revertSuccess: revertChange.success === true || fullAccessBlocked
}
```

| Check                 | Expected |
| --------------------- | -------- |
| `configChangeSuccess` | `true`   |
| `configChangeKeys`    | `true`   |
| `revertSuccess`       | `true`   |

### 27.6 Staleness, Auto Prune & Database Optimization

```javascript
// Test code:
// markAnchorsStale
const markStale = await mj.core.markAnchorsStale({
  updates: [
    { id: 1, status: "stale" },
    { id: 2, status: "invalidated" }
  ]
})
// Assert markStale.impacted_entries array on invalidated transitions

// runAutoPrune
const prune = await mj.admin.runAutoPrune({
  dry_run: true
})

// optimizeDatabase (dry_run + boundary check)
const optDry = await mj.admin.optimizeDatabase({
  target: "personal",
  vacuum: "auto",
  freelist_threshold: 0.1,
  dry_run: true
})
const optBadThreshold = await mj.admin.optimizeDatabase({
  freelist_threshold: 1.5
})

// getConsolidationPlan (happy path + boundary checks)
const planWs = await mj.admin.getConsolidationPlan({ workspace_id: "test-ws" })
const planAll = await mj.admin.getConsolidationPlan({ workspace_id: "*" })
const planBlankWs = await mj.admin.getConsolidationPlan({ workspace_id: "   " })
const planBadOlder = await mj.admin.getConsolidationPlan({ older_than_days: 366 })
const planBadOrphan = await mj.admin.getConsolidationPlan({ orphan_window_days: 91 })
const planBadLimit = await mj.admin.getConsolidationPlan({ sample_limit: 51 })

return {
  markStaleSuccess: markStale.success || markStale.code === "RESOURCE_NOT_FOUND",
  pruneSuccess: prune.success,
  pruneHasCounts: prune.prunedCount !== undefined,
  optDrySuccess: optDry.success && optDry.dryRun === true && optDry.integrityOk === true,
  optBadRejected: optBadThreshold.success === false,
  planWsSuccess: planWs.success === true && planWs.workspaceId === "test-ws" && typeof planWs.anchorBacklog?.totalPending === "number" && typeof planWs.anchorBacklog?.totalStale === "number" && typeof planWs.anchorBacklog?.byWorkspace === "object",
  planAllSuccess: planAll.success === true && planAll.workspaceId === "*" && typeof planAll.anchorBacklog?.totalPending === "number" && typeof planAll.anchorBacklog?.totalStale === "number" && typeof planAll.anchorBacklog?.byWorkspace === "object",
  planBoundsRejected:
    planBlankWs.success === false &&
    planBadOlder.success === false &&
    planBadOrphan.success === false &&
    planBadLimit.success === false
}
```

| Check                 | Expected |
| --------------------- | -------- |
| `markStaleSuccess`    | `true`   |
| `pruneSuccess`        | `true`   |
| `pruneHasCounts`      | `true`   |
| `optDrySuccess`       | `true`   |
| `optBadRejected`      | `true`   |
| `planWsSuccess`       | `true`   |
| `planAllSuccess`      | `true`   |
| `planBoundsRejected`  | `true`   |

---

## Success Criteria

- `list_tags` returns tag list via Code Mode
- `merge_tags` consolidates tags correctly — source removed, target exists
- `merge_tags` returns structured errors for same-tag and nonexistent source
- `updateConfiguration` updates server configuration via Code Mode when `--codemode-internal-full-access` is enabled, or returns structured `PERMISSION_DENIED` otherwise
- `markAnchorsStale` successfully marks anchors as stale/invalidated (returning 1-hop `impacted_entries` on `invalidated` transitions) or safely ignores missing entries
- `runAutoPrune` executes dry-run successfully and returns stats
- `optimizeDatabase` executes `dry_run: true` returning integrity/FK/WAL/freelist stats and rejects invalid `freelist_threshold` values
- `getConsolidationPlan` returns read-only consolidation plan for `{ workspace_id: "test-ws" }` and `{ workspace_id: "*" }` (explicit wildcard required when outer `mj_execute_code` binds `workspace_id`) and rejects blank `workspace_id` / out-of-range bounds (`older_than_days`, `orphan_window_days`, `sample_limit`)
