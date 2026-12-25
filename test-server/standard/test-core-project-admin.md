# Re-Test memory-journal-mcp — Project Admin

**Scope:** Project management operations (register, update, delete, get, and list projects).

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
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

## Phase 8: Project Admin Tools

### 8.1 Project Management

> [!NOTE]
> - `register_project`, `update_project`, and `delete_project` mutate the disk project registry regardless of `use_test_db: true`. Call `list_projects` first to record the baseline registry, use only throwaway names (`"test-proj"`, `"updated-proj"`, `"test-proj-2"`), and run `delete_project` cleanup + re-verify `list_projects` matches baseline afterward.
> - When `ALLOWED_IO_ROOTS` excludes `/tmp` (e.g., Windows hosts with explicit `ALLOWED_IO_ROOTS`), `"/tmp/test-proj"` returns `VALIDATION_ERROR` (`Invalid or unsafe project path: '/tmp/test-proj'`); verify that rejection and substitute a throwaway path inside an active `ALLOWED_IO_ROOTS` root (`<allowed_root>/test-proj`) so the CRUD lifecycle executes cleanly.

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Baseline snapshot       | `list_projects`                                                                                                    | Returns baseline `projects`, `items`, and `data` arrays so post-test restoration can be verified                         |
| Register new project    | `register_project(name: "test-proj", absolute_path: "<allowed_root>/test-proj", project_number: 99991, audit_profile: ["doc-audit"], audit_matchers: { "doc-audit": ["docs/"] })` | `{ success: true, project: { name: "test-proj", path: "...", project_number: 99991, audit_profile: ["doc-audit"], audit_matchers: { "doc-audit": ["docs/"] } } }` (no `workspace_id` or `projectName` field) |
| List projects           | `list_projects`                                                                                                    | Returns all projects including `"test-proj"` (with `audit_profile` and `audit_matchers`) in `projects`, `items`, and `data` |
| Get project             | `get_project(name: "test-proj")` and `get_project(project_number: 99991)`                                          | Returns `"test-proj"` details (`audit_profile`, `audit_matchers`); mismatched `get_project(name: "test-proj", project_number: 99992)` returns `VALIDATION_ERROR` |
| Update project          | `update_project(name: "test-proj", new_name: "updated-proj", absolute_path: "<allowed_root>/updated-proj", project_number: 99992, audit_matchers: null)` | Project is renamed to `"updated-proj"` with updated `path`, `project_number: 99992`, and cleared `audit_matchers` |
| Delete project          | `delete_project(name: "updated-proj")`                                                                             | `{ success: true, message: "Project 'updated-proj' deleted." }`                                                        |
| Get deleted project     | `get_project(name: "updated-proj")`                                                                                | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "🛠️ AUTONOMOUS HEALING: Project not found: 'updated-proj'" }`   |
| Register duplicate      | `register_project(name: "test-proj", absolute_path: "<allowed_root>/test-proj", project_number: 99991)` twice, then `"TEST-PROJ"` and `project_number: 99991` on `"test-proj-2"` | Exact-case second call succeeds idempotently (`idempotentHint: true`); `"TEST-PROJ"` and duplicate `project_number` return `CONFLICT` (`code: "CONFLICT"`). Clean up `"test-proj"` with `delete_project`. |
| Invalid project update  | `update_project(name: "ghost")`                                                                                    | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "🛠️ AUTONOMOUS HEALING: Project not found: 'ghost'" }`          |
| Boundary & path checks  | `register_project` / `update_project` with `"/tmp/test-proj"` (outside `ALLOWED_IO_ROOTS`), `"relative/path"`, `".."`, `"C:\\Windows\\System32"`, `project_number: 0` / `"abc"`, `audit_matchers: { "code-quality": ["src/"] }` (Big Four override) or `{ "doc-audit": ["../etc"] }` (traversal), or blank/`"*"`/control-char/`>255`-char `name` | Structured `VALIDATION_ERROR` across `register_project`, `update_project`, `get_project`, and `delete_project`           |
| Strict unknown keys     | `register_project` / `list_projects` / `get_project` / `update_project` / `delete_project` with `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `register_project` registers `"test-proj"` inside `ALLOWED_IO_ROOTS` and returns `{ success: true, project: { name, path, ... } }` (without hallucinated `workspace_id`).
- `list_projects` includes `"test-proj"` while registered and matches the exact baseline after `delete_project` cleanup.
- `get_project` retrieves `"test-proj"` by `name` or `project_number`, rejects mismatched `name` + `project_number` (`VALIDATION_ERROR`), and returns `RESOURCE_NOT_FOUND` after deletion.
- `update_project` renames/updates registered projects cleanly and returns `RESOURCE_NOT_FOUND` for missing targets (`"ghost"`).
- Exact-case duplicate `register_project` succeeds idempotently while case-insensitive name collisions and duplicate `project_number` values reject with `CONFLICT`.
- Path traversal, system directories, out-of-root paths (such as `/tmp/test-proj` when excluded by `ALLOWED_IO_ROOTS`), blank/control-char/over-length names, invalid `project_number`, and `.strict()` unknown keys reject with structured `VALIDATION_ERROR`.