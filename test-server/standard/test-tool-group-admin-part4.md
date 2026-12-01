# Re-Test memory-journal-mcp — Admin Tool Group

**Scope:** Deterministic verification of Admin operations (`get_project`, `optimize_database`, `search_audit_log`) against strict error handling constraints.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
- Seed data from `test-seed.md` must be present.

**Workflow after testing:**

1. Create a plan to fix any issues found or potential improvement opportunities, including changes to `src/constants/instructions/markdown/*.md` (then run `pnpm run generate:instructions`). **Do NOT edit this test prompt file directly.** **If you encounter parameter or tool hallucinations during testing, intercept them gracefully in the server code (e.g., `src/filtering/tool-filter.ts`) so future agents succeed automatically.**
2. Use `test-server/tool-reference.md` and `test-server/scripts/tool-map.json` as sources of truth and ensure fixes comply with the `mcp-builder` skill.
3. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm run lint` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
   - DO NOT perform live server verification. DO NOT wait for a server restart. DO NOT pause or send a message asking the user to refresh the server.
4. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "type(scope): message" --impact <0.1-1.0> --confidence <0.1-1.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm run lint` and `pnpm run typecheck` yourself, you are autonomous.
5. Provide a very brief final summary.
   - **Include Total Token Estimate:** Sum the `_meta.tokenEstimate` from all tool responses (or read `memory://metrics/summary`) and report the total estimated tokens that actually entered the context window during this test pass.
---

## 1. Zod Boundary & Type Mismatch Matrix

> [!NOTE]
> - **Read-Only Registry (`get_project`)**: Query an existing registered project (`name: "memory-journal-mcp"` or `project_number: 5`) without mutating the disk project registry; confirm `list_projects` matches its baseline afterward.
> - **Test DB Isolation, Live Team DB & Unavailable Vector (`optimize_database`, `add_to_vector_index`)**: When `memory://health` reports `teamDatabase.configured === true` and `vectorIndex.available === true`, verify `optimize_database({ target: "team" })` without Team DB (`CONFIGURATION_ERROR`) via `tests/database/maintenance-operations.test.ts` and unavailable-vector `add_to_vector_index` (`CONFIGURATION_ERROR`) via `tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`. With `use_test_db: true` in live test passes, `optimize_database({})` executes safely against `testDb` (`mcp_test_db.db`) without touching `mj-production.db`, leaving `S1–S17` seed fixtures and baseline tags intact.
> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation may block non-matching types (`name: 123`, `vacuum: "invalid"`) or empty `{}` depending on client strictness; verify raw MCP `{}` and type-mismatch handling via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/admin-batch.test.ts`, and `tests/unit/config-and-project-tools.test.ts`.

| Tool                | Happy Path                                                         | Domain Error Test                                                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                     |
| ------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `get_project`       | Fetch registered (`name: "memory-journal-mcp"` / `project_number: 5`) | `name: "nonexistent-proj-999"` (`RESOURCE_NOT_FOUND`), `"   "` / `"*"` / control chars (`VALIDATION_ERROR`), mismatched `project_number` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`get_project({})` / `zod-sweep`)                     | `name: 123` (`VALIDATION_ERROR` via `call-interceptor` / `stdio-transport`), `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |
| `search_audit_log`  | Query recent log (`limit: 5`, `tool_name`, `category`/`status`, scoped `workspace_id`/`project_number`) | `limit: 1001` / `0` (`VALIDATION_ERROR`), blank `workspace_id: "   "` (`VALIDATION_ERROR`), reversed/invalid `date_range` (`VALIDATION_ERROR`), mismatched `project_number` (`VALIDATION_ERROR`) | Should succeed (defaults: `limit: 100`)                                  | `limit: "abc"` / `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                |
| `optimize_database` | `target: "personal", vacuum: "auto", freelist_threshold: 0.1, dry_run: true` | `freelist_threshold: 1.5` / `-0.1` (`VALIDATION_ERROR`), `target: "team"` without Team DB (`CONFIGURATION_ERROR` via Vitest when `teamDatabase.configured === true`) | Should succeed (`target: "personal"`, `vacuum: "auto"`, `dry_run: false`) | `vacuum: "invalid"` / `freelist_threshold: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)       |

### Specific Domain Checks

- **Same-Tag Merging (`merge_tags`)**: Ensure `merge_tags` rejects both exact (`x` -> `x`) and case-insensitive (`x` -> `X`) same-tag inputs with `{ success: false, code: "VALIDATION_ERROR" }`.
- **Unavailable Vector (`add_to_vector_index`)**: Triggering `add_to_vector_index` without an initialized vector db gracefully rejects with `{ success: false, code: "CONFIGURATION_ERROR" }` (verified live when uninitialized or via `tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`).

## 2. Integrity & Boundary Testing

| Test                                 | Action                                                                                                           | Verification                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Project Registry Read Integrity      | Call `get_project` by `name` and `project_number`, plus forbidden keys (`"   "`, `"*"`, control chars) and `.strict()` unknown keys | Valid lookups return the registered project without mutating disk config; invalid inputs return structured `VALIDATION_ERROR` or `RESOURCE_NOT_FOUND`. |
| Audit Scope & Date Boundary Parity   | Call `search_audit_log` with `workspace_id`/`project_number`, valid/invalid `date_range`, `limit` bounds (`0`, `1001`, `"abc"`), and defaults (`{}`) | Valid scoped queries return sanitized `<untrusted_remote_content>` records with scope `warning`; invalid bounds/dates/workspaces return `VALIDATION_ERROR`. |
| Physical DB Integrity & Seed Safety  | Call `optimize_database` (`dry_run: true`, `dry_run: false` via `{}` with `use_test_db: true`, and `target: "both"`) | `integrityOk: true` and `foreignKeysOk: true` on `testDb`/`testTeamDb`; `S1–S17` seed entries and baseline `18` tags in `test-ws` remain intact. |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Agent reports the Total Token Estimate in the final summary (using `_meta.tokenEstimate` from responses). The tokens tracked should only count the estimated tokens that actually entered the context window.
- `get_project` returns registered projects cleanly by `name` or `project_number`, returns `RESOURCE_NOT_FOUND` for non-existent projects, and rejects empty `{}`, forbidden/control-char names, mismatched/invalid `project_number`, non-string `name`, and `.strict()` unknown keys with `VALIDATION_ERROR` without `-32602` leakage.
- `search_audit_log` succeeds with defaults (`{}`) and filtered queries, and rejects out-of-range/non-numeric `limit`, invalid/reversed `date_range`, blank `workspace_id`, mismatched `project_number`, and `.strict()` unknown keys with `VALIDATION_ERROR`.
- `optimize_database` executes `dry_run: true` and default `{}` cleanly against the isolated test DB (`integrityOk: true`, `foreignKeysOk: true`, `S1–S17` and baseline tags intact), rejects invalid `freelist_threshold`/`vacuum`/unknown keys (`VALIDATION_ERROR`), and returns `CONFIGURATION_ERROR` for `target: "team"` when Team DB is unconfigured (`tests/database/maintenance-operations.test.ts`).
- `merge_tags` rejects same-tag (exact and case-insensitive) merges (`VALIDATION_ERROR`), and `add_to_vector_index` falls back safely (`CONFIGURATION_ERROR`) without MCP crashes when vector search is uninitialized.