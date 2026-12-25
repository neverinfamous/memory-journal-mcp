
# Re-Test memory-journal-mcp — Team IO & Export

**Scope:** Team export and markdown interoperability (`team_export_entries`, `team_export_markdown`, `team_import_markdown`, `team_import_external`), plus strict schema, `ALLOWED_IO_ROOTS`, and scope boundary validation.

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


### 14.12 Team IO & Export

> [!NOTE]
> - **Test DB, Scope & Seed Isolation**: Pass `use_test_db: true`, `workspace_id: "test-ws"`, and `project_number: 999` on EVERY live Direct MCP call (`team_export_entries`, `team_export_markdown`, `team_import_markdown`, `team_import_external`) so `mj-production.db` and `memory-journal-team.db` stay untouched and queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`.
> - **IO Sandbox (`ALLOWED_IO_ROOTS`) & Cleanup**: Relative `"tmp_team_md"` / `"tmp_ext_md"` escapes `ALLOWED_IO_ROOTS` when server CWD is outside allowed roots, and `team_export_markdown` refuses `os.tmpdir()`. Substitute throwaway folders inside an active `ALLOWED_IO_ROOTS` root (`<allowed_root>/tmp_team_md`, `<allowed_root>/tmp_ext_md`, `<allowed_root>/tmp_team_agg`), isolate `dry_run: false` writes into a disposable workspace (`"ws-team-io-probe"`, cleaning up created entries with `team_batch_delete_entries(..., permanent: true)`), and delete ALL temporary exported/imported folders afterward.
> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `output_dir: 123`, `source_dir: 123`, `source_format: 123`, `start_date: 123`, `workspace_id: 123`) and `5 MB` `team_export_entries` payload caps (`truncated: true`) are verified via `tests/handlers/team-io-validation.test.ts`, `tests/handlers/team-data.test.ts`, `tests/handlers/team-io-tools.test.ts`, `tests/e2e/payloads-team-happy.spec.ts`, `tests/e2e/payloads-team.spec.ts`, and `tests/e2e/stdio-transport.spec.ts`.

| Test                    | Command/Action                                                                                                                               | Expected Result                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Export JSON             | `team_export_entries(workspace_id: "test-ws", project_number: 999, format: "json", limit: 5, use_test_db: true)`                             | `success: true`, `format: "json"`, `data` JSON array string (`author` enriched), `count <= 5`, `truncated: false`        |
| Export markdown         | `team_export_entries(workspace_id: "test-ws", project_number: 999, format: "markdown", limit: 5, use_test_db: true)`                         | `success: true`, `format: "markdown"`, `data` string with `# Team Journal Export` and entry metadata                     |
| Export filters & wild   | `team_export_entries(workspace_id: "test-ws", project_number: 999, entry_type: "project_decision", tags: ["architecture"], ...)` & `workspace_id: "*"` & `start_date: "2099-01-01"` | Filters entries cleanly; wildcard read succeeds scoped by `project_number: 999`; future window returns `count: 0`        |
| IO Export markdown      | `team_export_markdown(workspace_id: "test-ws", project_number: 999, output_dir: "<allowed_root>/tmp_team_md", limit: 5, use_test_db: true)` | Generates `.md` files with JSON frontmatter (`mj_id`, `entry_type`, `author`, `tags`, `workspace_id`, `project_number`)  |
| IO Import external      | Create Notion/Obsidian/Logseq fixtures in `<allowed_root>/tmp_ext_md`, run `team_import_external(workspace_id: "test-ws", project_number: 999, source_dir: "<allowed_root>/tmp_ext_md", source_format: "obsidian" / "notion" / "logseq", dry_run: true, use_test_db: true)` | Parses external knowledge base formats cleanly (`dry_run: true`, `created >= 1`)                                        |
| IO Import dry run       | `team_import_markdown(workspace_id: "test-ws", project_number: 999, source_dir: "<allowed_root>/tmp_team_md", dry_run: true, use_test_db: true)` | Returns mock counts (`created: 0`, `updated: 5`, `dry_run: true`) and resolves caller `author`                           |
| Import invalid & live   | Test YAML `type: "invalid_type"` (`AGGREGATE_ERROR`), JSON `entry_type: "invalid_type"` (`VALIDATION_ERROR`), plus live `dry_run: false` round-trip in disposable `"ws-team-io-probe"` followed by `team_batch_delete_entries(..., permanent: true)` | Structured error reporting without mutating `"test-ws"` `S11`/`S12`/`S15–S17`; disposable probe entry verified & deleted |
| Path traversal defense  | `team_export_markdown(output_dir: "../escape", ...)`, `team_import_markdown(source_dir: "../escape", ...)`, `team_import_external(source_dir: "../escape", ...)` | Structured `PATH_TRAVERSAL` rejecting `..` and out-of-root paths                                                         |

### 14.12b Strict Schema & Boundary Validation

| Test                           | Command/Action                                                                                                                               | Expected Result                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Blank, wildcard & tenant scope | Pass `workspace_id: ""` / `"   "` across all 4 tools; `workspace_id: "*"` on markdown export/import tools; missing `project_number` for `"test-ws"`, `workspace_id: "test-ws", project_number: 5`, `workspace_id: "memory-journal-mcp", project_number: 999`, and `project_number: 0` / `"01"` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation) |
| Empty, whitespace, bounds & keys | Call `{}` on all 4 tools; pass `output_dir: "   "` / `source_dir: "   "`, `limit: 0` / `501` (`5001` on `team_export_entries`) / `"abc"`, `start_date: "2026-02-30"`, `start_date > end_date`, `format: "yaml"`, `source_format: "invalid"`, `default_entry_type: "invalid"`, conflicting aliases (`path` / `type` / `source`), and `unknown_key_xyz: 123` | Every invalid or conflicting call returns structured `VALIDATION_ERROR` (never raw `-32602`); string coercions (`"999"`, `"5"`) succeed cleanly |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_export_entries` exports JSON and Markdown for `"test-ws"` (`project_number: 999`, `use_test_db: true`), respects `entry_type`/`tags`/`start_date`/`end_date`/`limit` filters and wildcard read (`project_number`-scoped), and truncates >5 MB payloads (`truncated: true`).
- `team_export_markdown`, `team_import_markdown`, and `team_import_external` operate cleanly inside `ALLOWED_IO_ROOTS` (refusing `..`, out-of-root paths, and `os.tmpdir()`), preserve `author` frontmatter, parse Notion/Obsidian/Logseq formats, surface `AGGREGATE_ERROR`/`VALIDATION_ERROR` on malformed files, and clean up all temporary dirs and disposable entries.
- `StrictWorkspaceIdSchema`, non-whitespace directory validation, `StrictProjectNumberSchema`, `.strict()` unknown keys, conflicting alias rejection, calendar/date validation, numeric bounds, and tenant ownership checks reject invalid inputs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.