# Re-Test memory-journal-mcp — Code Mode: Core CRUD Advanced

Test core CRUD operations through the Code Mode mj.* API bridge (Advanced cases).

**Scope:** 1 tool (mj_execute_code), Phase 20B — ~9 test cases.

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

## Phase 20B: Core CRUD Advanced via Code Mode

### 20.11 Update Entry — isPersonal Toggle

```javascript
// Test code:
const created = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'CM3 personal toggle test' })
const id = created.entry.id

// Toggle to non-personal
const toggled = await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, is_personal: false })
const verify1 = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: id })

// Toggle back to personal
const toggledBack = await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, is_personal: true })
const verify2 = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: id })

return {
  toggleSuccess: toggled.success,
  isPersonalFalse: verify1.entry?.isPersonal === false,
  toggleBackSuccess: toggledBack.success,
  isPersonalTrue: verify2.entry?.isPersonal === true,
}
```

| Check               | Expected |
| ------------------- | -------- |
| `toggleSuccess`     | `true`   |
| `isPersonalFalse`   | `true`   |
| `toggleBackSuccess` | `true`   |
| `isPersonalTrue`    | `true`   |

### 20.12 Create Entry — issueUrl Auto-Population

| Test                    | Code                                                                                                                                                                                                                                       | Expected Result                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| issueUrl auto-populated | `const ctx = await mj.github.getGithubContext({ repo: "memory-journal-mcp" }); const r = await mj.core.createEntry({ workspace_id: "memory-journal-mcp", project_number: 5, content: "CM3 issue link", issue_number: 1 }); return { success: r.success, issueUrl: r.entry?.issueUrl };` | `success: true`, `issueUrl` contains github URL or is auto-populated (uses registered repo `memory-journal-mcp` / `project_number: 5`, since unregistered `test-ws` deliberately blocks CWD GitHub URL auto-population) |

### 20.13 Get Entry History

```javascript
// Test code:
const created = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'CM3 history test v1' })
const id = created.entry.id

await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, content: 'CM3 history test v2' })
await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, content: 'CM3 history test v3' })

const history = await mj.core.getEntryHistory({ workspace_id: "test-ws", project_number: 999, entry_id: id })

return {
  historyCount: history.history?.length,
  firstRevNumber: history.history?.[0]?.revisionId,
  firstRevContent: history.history?.[0]?.content,
  secondRevNumber: history.history?.[1]?.revisionId,
  secondRevContent: history.history?.[1]?.content,
}
```

| Check              | Expected                |
| ------------------ | ----------------------- |
| `historyCount`     | `2`                     |
| `firstRevNumber`   | `2`                     |
| `firstRevContent`  | `"CM3 history test v2"` |
| `secondRevNumber`  | `1`                     |
| `secondRevContent` | `"CM3 history test v1"` |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.
- See part 2 for remaining success criteria.
