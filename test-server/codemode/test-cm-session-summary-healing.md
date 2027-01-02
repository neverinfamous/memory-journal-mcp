# Test memory-journal-mcp — Code Mode: Session Summary Hallucination Healing

Test the Code Mode Sandbox resilience for Session Summary specific hallucinations.

**Scope:** `mj_execute_code`, Phase 31.5 — Session Summary Auto-Healing and Team Aliases.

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

## Phase 31.5: Session Summary Header Normalization & Team Alias Healing

Test that when an agent uses the `mj.team.createEntry` alias (instead of `teamCreateEntry`), it works.
Test that mangled headers (`## Accomplishments`) or completely missing headers in a session-summary tag are gracefully auto-healed in the dispatcher before Zod validation.

```javascript
// Test 1: mj.core.createEntry with mangled headers
const entry1 = await mj.core.createEntry({
  workspace_id: "test-ws",
  project_number: 999,
  tags: ['session-summary'],
  entry_type: 'retrospective',
  auto_context: { commits: ['abc1234'] },
  content: `
## Accomplishments
- Fixed some bugs

## Blockers
- None

## Next steps
- More tests
`
});

// Test 2: mj.team.createEntry with NO headers
const entry2 = await mj.team.createEntry({
  workspace_id: "test-ws",
  project_number: 999,
  tags: ['session-summary'],
  entry_type: 'retrospective',
  auto_context: { commits: ['abc1234'] },
  content: `This is just a flat blob of text. I forgot to use any headers.`
});

// Test 3: mj.team.teamUpdateEntry healing headers
const updateRes = await mj.team.teamUpdateEntry({
  entry_id: entry2.id ?? entry2.entry?.id,
  workspace_id: "test-ws",
  project_number: 999,
  content: `
## Done
- Updated

## Unfinished/Blocked
- None
`
});

// Verify test 1
const hasAccomplished1 = entry1.entry?.content?.includes('## Accomplished');
const hasCommits1 = entry1.entry?.content?.includes('## Commits'); // This should have been auto-appended

// Verify test 2
const hasAccomplished2 = entry2.entry?.content?.includes('## Accomplished');
const hasContext2 = entry2.entry?.content?.includes('## Context for Next Session');

// Verify test 3
const hasAccomplished3 = updateRes.entry?.content?.includes('## Accomplished');

// Cleanup
await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry1.id ?? entry1.entry?.id, permanent: true });
await mj.team.teamDeleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry2.id ?? entry2.entry?.id, expected_version: updateRes.entry?.version ?? 2 });

return {
  test1Success: entry1.success,
  test1MangledHealed: hasAccomplished1,
  test1MissingAppended: hasCommits1,
  test2Success: entry2.success,
  test2HeadersInjected: hasAccomplished2 && hasContext2,
  test3Success: updateRes.success,
  test3Healed: hasAccomplished3
}
```

| Check                  | Expected |
| ---------------------- | -------- |
| `test1Success`         | `true`   |
| `test1MangledHealed`   | `true`   |
| `test1MissingAppended` | `true`   |
| `test2Success`         | `true`   |
| `test2HeadersInjected` | `true`   |
| `test3Success`         | `true`   |
| `test3Healed`          | `true`   |

---

## Success Criteria

- The `mj.team.createEntry` alias resolves correctly to `teamCreateEntry`.
- Hallucinated headers like `## Accomplishments`, `## Blockers`, and `## Next steps` are regex-replaced with their canonical equivalents.
- Completely missing required headers (like `## Commits`) are automatically appended to the bottom of the content string to prevent a validation error.
