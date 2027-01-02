# Re-Test memory-journal-mcp — Code Mode: Relationships & Visualization

Test relationship linking (all types), duplicate detection, error paths, and Mermaid visualization through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 24 — ~5 test cases covering relationships and visualization via Code Mode.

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

## Phase 24: Relationships & Visualization via Code Mode

### 24.1 Link Entries — All Relationship Types

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 4 })
const ids = r.entries.map((e) => e.id)
if (ids.length < 4) return { error: 'Need at least 4 entries' }

const ref = await mj.relationships.linkEntries({
  from_entry_id: ids[0],
  to_entry_id: ids[1],
  relationship_type: 'references',
})
const impl = await mj.relationships.linkEntries({
  from_entry_id: ids[0],
  to_entry_id: ids[2],
  relationship_type: 'implements',
  description: 'Implements the spec',
})
const blocked = await mj.relationships.linkEntries({
  from_entry_id: ids[0],
  to_entry_id: ids[3],
  relationship_type: 'blocked_by',
})
const resolved = await mj.relationships.linkEntries({
  from_entry_id: ids[1],
  to_entry_id: ids[2],
  relationship_type: 'resolved',
})
const caused = await mj.relationships.linkEntries({
  from_entry_id: ids[2],
  to_entry_id: ids[3],
  relationship_type: 'caused',
})
return {
  refSuccess: ref.success,
  implSuccess: impl.success,
  implHasDesc: !!impl.relationship?.description,
  blockedSuccess: blocked.success,
  resolvedSuccess: resolved.success,
  causedSuccess: caused.success,
  entryIds: ids,
}
```

| Check          | Expected |
| -------------- | -------- |
| All `*Success` | `true`   |
| `implHasDesc`  | `true`   |

### 24.2 Link Entries — Duplicate & Error Paths

```javascript
// Test code (run after 24.1; Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 2 })
const [a, b] = r.entries.map((e) => e.id)

const dup = await mj.relationships.linkEntries({
  from_entry_id: a,
  to_entry_id: b,
  relationship_type: 'references',
})
const reverse = await mj.relationships.linkEntries({
  from_entry_id: b,
  to_entry_id: a,
  relationship_type: 'references',
})
const badSource = await mj.relationships.linkEntries({
  from_entry_id: 999999,
  to_entry_id: b,
  relationship_type: 'references',
})
const badTarget = await mj.relationships.linkEntries({
  from_entry_id: a,
  to_entry_id: 999999,
  relationship_type: 'references',
})
return {
  dupDetected: dup.duplicate === true,
  dupHasMessage: !!dup.message,
  reverseSuccess: reverse.success,
  badSourceFailed: badSource.success === false,
  badTargetFailed: badTarget.success === false,
}
```

| Check             | Expected                           |
| ----------------- | ---------------------------------- |
| `dupDetected`     | `true`                             |
| `reverseSuccess`  | `true` (reverse direction allowed) |
| `badSourceFailed` | `true`                             |
| `badTargetFailed` | `true`                             |

### 24.3 Visualize Relationships

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1 })
const id = r.entries[0].id

const viz = await mj.relationships.visualizeRelationships({ entry_id: id })
const vizTags = await mj.relationships.visualizeRelationships({ tags: ['architecture'] })
const vizDeep = await mj.relationships.visualizeRelationships({ entry_id: id, depth: 3 })
const vizLimit = await mj.relationships.visualizeRelationships({ entry_id: id, limit: 5 })
const vizBad = await mj.relationships.visualizeRelationships({ entry_id: 999999 })
return {
  hasMermaid: typeof viz.mermaid === 'string' && viz.mermaid.length > 0,
  hasNodes: Array.isArray(viz.nodes) && viz.nodes.length > 0,
  hasEdges: Array.isArray(viz.edges),
  entryCount: viz.entry_count,
  relCount: viz.relationship_count,
  tagVizHasMermaid: typeof vizTags.mermaid === 'string',
  deepEntryCount: vizDeep.entry_count,
  limitEntryCount: vizLimit.entry_count,
  badNotFound: !!vizBad.error && vizBad.error.includes('not found'),
}
```

| Check         | Expected |
| ------------- | -------- |
| `hasMermaid`  | `true`   |
| `hasNodes`    | `true`   |
| `hasEdges`    | `true`   |
| `entryCount`  | ≥ 1      |
| `badNotFound` | `true`   |

### 24.4 Unlink Entries (`unlinkEntries`) & 9-Alias Parity

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const a = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'CM24 unlink source' })
const b = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'CM24 unlink target' })
await mj.relationships.linkEntries({ from_entry_id: a.entry.id, to_entry_id: b.entry.id, relationship_type: 'relates_to' })
await mj.relationships.linkEntries({ from_entry_id: a.entry.id, to_entry_id: b.entry.id, relationship_type: 'depends_on' })
const unlinkOne = await mj.relationships.unlinkEntries({
  from_entry_id: a.entry.id,
  to_entry_id: b.entry.id,
  relationship_type: 'duplicates', // alias for 'references'
})
const unlinkZero = await mj.relationships.unlinkEntries({
  from_entry_id: a.entry.id,
  to_entry_id: b.entry.id,
  relationship_type: 'references',
})
const unlinkAll = await unlinkEntries(a.entry.id, b.entry.id)
await mj.admin.batchDeleteEntries({ entry_ids: [a.entry.id, b.entry.id], permanent: true })
return {
  unlinkOneOk: unlinkOne.success === true && unlinkOne.deleted === true && unlinkOne.deleted_count === 1,
  unlinkZeroOk: unlinkZero.success === true && unlinkZero.deleted === false && unlinkZero.deleted_count === 0,
  unlinkAllOk: unlinkAll.success === true && unlinkAll.deleted === true && unlinkAll.deleted_count === 1,
}
```

| Check          | Expected |
| -------------- | -------- |
| `unlinkOneOk`  | `true`   |
| `unlinkZeroOk` | `true`   |
| `unlinkAllOk`  | `true`   |

### 24.5 Cross-Workspace Relationships & Boundary Guards

```javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const src = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'CM24 cross-ws source' })
const dst = await mj.core.createEntry({ workspace_id: "ws-cm24-target", project_number: 999, content: 'CM24 cross-ws target' })
const linked = await mj.relationships.linkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_workspace_id: 'ws-cm24-target',
  target_project_number: 999,
})
const badTargetWild = await mj.relationships.linkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_workspace_id: '*',
})
const badOrphanProj = await mj.relationships.linkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_project_number: 999,
})
const crossViz = await mj.relationships.visualizeRelationships({
  workspace_id: '*',
  cross_workspace_only: true,
})
const badCrossViz = await mj.relationships.visualizeRelationships({
  workspace_id: 'test-ws',
  cross_workspace_only: true,
})
const unlinked = await mj.relationships.unlinkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_workspace_id: 'ws-cm24-target',
  target_project_number: 999,
})
await mj.admin.deleteEntry({ entry_id: src.entry.id, workspace_id: 'test-ws', project_number: 999, permanent: true })
await mj.admin.deleteEntry({ entry_id: dst.entry.id, workspace_id: 'ws-cm24-target', project_number: 999, permanent: true })
return {
  linkedOk: linked.success === true,
  badTargetWildRejected: badTargetWild.success === false && badTargetWild.code === 'VALIDATION_ERROR',
  badOrphanProjRejected: badOrphanProj.success === false && badOrphanProj.code === 'VALIDATION_ERROR',
  crossVizOk: typeof crossViz.mermaid === 'string',
  badCrossVizRejected: badCrossViz.success === false && badCrossViz.code === 'VALIDATION_ERROR',
  unlinkedOk: unlinked.success === true && unlinked.deleted === true,
}
```

| Check                   | Expected |
| ----------------------- | -------- |
| `linkedOk`              | `true`   |
| `badTargetWildRejected` | `true`   |
| `badOrphanProjRejected` | `true`   |
| `crossVizOk`            | `true`   |
| `badCrossVizRejected`   | `true`   |
| `unlinkedOk`            | `true`   |

---

## Cleanup

After testing, remove all entries created during Phases 22-24:

```javascript
// Cleanup code:
const cmEntries = await mj.search.searchEntries({ workspace_id: "test-ws", project_number: 999, tags: ['codemode-test', 'codemode-pipeline-test'], limit: 50 })
const results = []
for (const e of cmEntries.entries) {
  if (e.tags?.includes('codemode-test') || e.tags?.includes('codemode-pipeline-test')) {
    const del = await mj.admin.deleteEntry({ entry_id: e.id, workspace_id: "test-ws", project_number: 999, permanent: true })
    results.push({ id: e.id, deleted: del.success })
  }
}
return { cleaned: results.length, details: results }
```

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- All relationship types (`references`, `implements`, `blocked_by`, `resolved`, `caused`) create via Code Mode
- `link_entries` with `description` persists the description
- Duplicate detection returns `duplicate: true`
- Nonexistent IDs return `success: false` with descriptive message
- `visualize_relationships` returns Mermaid with `nodes`/`edges`, supports tags/depth/limit filters
- `mj.relationships.unlinkEntries` / top-level `unlinkEntries` removes specific or all directed edges idempotently (`deleted`, `deleted_count`) and normalizes all 9 legacy aliases
- Nonexistent entry ID returns "not found" message
