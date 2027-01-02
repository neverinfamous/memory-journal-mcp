# Re-Test memory-journal-mcp — Code Mode: Team Analytics & Relationships

Test team analytics and relationships through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28.5, 28.6 — ~6 test cases.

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

## Phase 28: Team Analytics & Relationships via Code Mode

### 28.5 Team Analytics

```javascript
// Test code:
const stats = await mj.team.teamGetStatistics({})
if (!stats.success) return { success: false, error: stats.error }
const monthly = await mj.team.teamGetStatistics({ group_by: 'month' })
if (!monthly.success) return { success: false, error: monthly.error }
return {
  hasTotalEntries: typeof stats.totalEntries === 'number',
  hasEntriesByType: !!stats.entriesByType,
  hasAuthors: Array.isArray(stats.authors),
  monthlyHasPeriods: Array.isArray(monthly.entriesByPeriod),
}
```

| Check               | Expected |
| ------------------- | -------- |
| `hasTotalEntries`   | `true`   |
| `hasEntriesByType`  | `true`   |
| `hasAuthors`        | `true`   |
| `monthlyHasPeriods` | `true`   |

### 28.6 Team Relationships

```javascript
// Test code:
const r = await mj.team.teamGetRecent({ workspace_id: "test-ws", project_number: 999, limit: 2 })
if (!r.success) return { success: false, error: r.error }
const [a, b] = r.entries.map((e) => e.id)

const linked = await mj.team.teamLinkEntries({
  workspace_id: "test-ws",
  project_number: 999,
  from_entry_id: a,
  to_entry_id: b,
  relationship_type: 'references',
  description: 'CM4 team link test',
})
const dup = await mj.team.teamLinkEntries({
  workspace_id: "test-ws",
  project_number: 999,
  from_entry_id: a,
  to_entry_id: b,
  relationship_type: 'references',
})
const viz = await mj.team.teamVisualizeRelationships({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: a,
  relationship_type: 'references',
  include_content: false,
  format: 'both',
})
const vizTag = await mj.team.teamVisualizeRelationships({
  workspace_id: "test-ws",
  project_number: 999,
  tag: 'codemode4-team-test',
})
const vizWild = await mj.team.teamVisualizeRelationships({
  workspace_id: "*",
  project_number: 999,
  entry_id: a,
})
const vizWildMissingProj = await mj.team.teamVisualizeRelationships({
  workspace_id: "*",
})
const unlinked = await mj.team.teamUnlinkEntries({
  workspace_id: "test-ws",
  project_number: 999,
  from_entry_id: a,
  to_entry_id: b,
  relationship_type: 'relates_to',
})
const unlinkZero = await mj.team.teamUnlinkEntries({
  workspace_id: "test-ws",
  project_number: 999,
  from_entry_id: a,
  to_entry_id: b,
  relationship_type: 'references',
})

return {
  linkSuccess: linked.success,
  hasDescription: !!linked.relationship?.description,
  dupDetected: dup.duplicate === true,
  hasMermaid: typeof viz.mermaid === 'string' && viz.mermaid.length > 0,
  nodeCount: viz.nodeCount,
  tagVizHasMermaid: typeof vizTag.mermaid === 'string',
  wildSuccess: vizWild.success,
  wildMissingProjErr: vizWildMissingProj.code,
  unlinkDeleted: unlinked.deleted === true && unlinked.deleted_count === 1,
  unlinkIdempotent: unlinkZero.deleted === false && unlinkZero.deleted_count === 0,
}
```

| Check            | Expected |
| ---------------- | -------- |
| `linkSuccess`    | `true`   |
| `hasDescription` | `true`   |
| `dupDetected`    | `true`   |
| `hasMermaid`     | `true`   |

---

## Success Criteria

- `team_get_statistics` returns `totalEntries`, `entriesByType`, `authors`
- `team_link_entries(workspace_id: "test-ws")` creates relationships with duplicate detection
- `team_unlink_entries(workspace_id: "test-ws")` removes specific or all directed team edges idempotently (`deleted`, `deleted_count`)
- `team_visualize_relationships(workspace_id: "test-ws")` returns Mermaid diagram (`graph LR` with typed arrows) and supports `relationship_type`, `include_content`, and `format`
