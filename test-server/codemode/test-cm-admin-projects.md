# Re-Test memory-journal-mcp — Code Mode: Admin Projects

Test project CRUD operations via Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 27.2 — ~5 test cases.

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

## Phase 27.2: Admin Projects via Code Mode

### Project CRUD

```javascript
// Test code (if ALLOWED_IO_ROOTS excludes /tmp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root):
// 1. Register project with audit_profile + audit_matchers
const register = await mj.admin.registerProject({
  name: 'test-codemode-project',
  absolute_path: '/tmp/test-codemode-project',
  project_number: 99991,
  audit_profile: ['doc-audit'],
  audit_matchers: { 'doc-audit': ['docs/'] }
})
const pNum = register.project?.name

// 2. Get project
const getP = pNum ? await mj.admin.getProject({ name: pNum }) : null

// 3. Update project (including clearing audit_matchers: null and checking Big Four / traversal rejection)
let updateP = null
let invalidMatcher = null
let emptyMatcher = null
if (pNum) {
  updateP = await mj.admin.updateProject({
    name: pNum,
    absolute_path: '/tmp/test-codemode-project-v2',
    audit_matchers: null
  })
  invalidMatcher = await mj.admin.updateProject({
    name: pNum,
    audit_matchers: { 'code-quality': ['src/'], 'doc-audit': ['../etc'] }
  })
  emptyMatcher = await mj.admin.updateProject({
    name: pNum,
    audit_matchers: {}
  })
}

// 4. List projects
const listP = await mj.admin.listProjects({})

// 5. Delete project
let deleteP = null
if (pNum) {
  deleteP = await mj.admin.deleteProject({ name: pNum })
}

return {
  registerSuccess: register.success,
  hasProjectNumber: register.project?.project_number === 99991,
  getSuccess: getP?.success,
  hasMatchersOnGet: Array.isArray(getP?.project?.audit_matchers?.['doc-audit']),
  updateSuccess: updateP?.success,
  clearedMatchers: updateP?.project?.audit_matchers === undefined,
  invalidMatcherRejected: invalidMatcher?.success === false && invalidMatcher?.code === 'VALIDATION_ERROR',
  emptyMatcherRejected: emptyMatcher?.success === false && emptyMatcher?.code === 'VALIDATION_ERROR',
  listCount: Object.keys(listP.projects ?? {}).length > 0,
  deleteSuccess: deleteP?.success
}
```

| Check              | Expected |
| ------------------ | -------- |
| `registerSuccess`  | `true`   |
| `hasProjectNumber` | `true`   |
| `getSuccess`             | `true`   |
| `hasMatchersOnGet`       | `true`   |
| `updateSuccess`          | `true`   |
| `clearedMatchers`        | `true`   |
| `invalidMatcherRejected` | `true`   |
| `emptyMatcherRejected`   | `true`   |
| `listCount`              | `true`   |
| `deleteSuccess`          | `true`   |

---

## Success Criteria

- `register_project` correctly creates a project and returns its number
- `get_project` successfully retrieves the new project
- `update_project` updates project metadata
- `list_projects` returns a list of projects
- `delete_project` successfully deletes the project
