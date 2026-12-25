# Re-Test memory-journal-mcp — IO & Markdown Interoperability

**Scope:** Exporting entries, Markdown filesystem roundtripping (import/export), and path validation.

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

## Phase 6: IO Tools

> [!NOTE]
> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`export_entries`, `export_markdown`, `import_markdown`, `import_external`) so `mj-production.db` and `data/` stay untouched. Pass `workspace_id: "test-ws"` on `export_entries` and `export_markdown` so `projectRegistry` does not redirect away from `S1–S14` seed fixtures.
> - **IO Sandbox (`ALLOWED_IO_ROOTS`) & Cleanup**: `export_markdown` refuses OS temp directories (`os.tmpdir()`). If `ALLOWED_IO_ROOTS` excludes `/workspace/memory-journal-mcp`, substitute a throwaway folder inside an active `ALLOWED_IO_ROOTS` root (or scratch dir when inside `ALLOWED_IO_ROOTS`) and delete ALL temporary exported/imported files afterward. Isolate `invalid.md` / `dry_run: false` writes into an empty throwaway folder or `"test-io-tmp"` so `test-ws` `S1–S17` and baseline `18` tags stay untouched.
> - **Client / `PreToolUse` Pre-Validation**: Verify raw `{}` calls, non-string schema type mismatches (`output_dir: 123`, `source_dir: 123`, `source_format: 123`), 5 MB `export_entries` payload truncation (`truncated: true`), and `ALLOWED_IO_ROOTS` failures via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/io-boundaries.spec.ts`, `tests/e2e/payloads-io.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/io-validation.test.ts`, `tests/handlers/io-tools.test.ts`, and `tests/unit/entity-lookups-revisions-and-io.test.ts`.

### 1. Legacy Export (`export_entries`)

| Test            | Command/Action                                                                            | Expected Result                                                                               |
| --------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Export JSON     | `export_entries(workspace_id: "test-ws", format: "json", limit: 5)`                       | JSON export with `entries` array (`count <= 5`)                                               |
| Export JSON Lrg | `export_entries(workspace_id: "test-ws", format: "json", limit: 5000)`                    | JSON export (`truncated: true` if >5 MB payload exceeded; verified in `io-validation.test.ts`) |
| Export markdown | `export_entries(workspace_id: "test-ws", format: "markdown", limit: 5)`                   | Markdown export with `content` string                                                         |
| Export with tag | `export_entries(workspace_id: "test-ws", format: "json", tags: ["architecture"], limit: 10)` | Only entries with `"architecture"` tag returned                                              |
| Export future   | `export_entries(workspace_id: "test-ws", format: "json", start_date: "2099-01-01", limit: 100)` | Returns 0 entries (date filter enforced)                                                 |
| Wildcard read   | `export_entries(workspace_id: "*", format: "json", limit: 5)`                             | Read-only wildcard export succeeds across all workspaces                                      |

### 2. Markdown File Orchestration (`export_markdown` & `import_markdown`)

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup temp dir          | Ensure a throwaway folder exists inside `ALLOWED_IO_ROOTS` (e.g., `<allowed_root>/test_export`)                    | Temporary directory is ready                                                                                                                         |
| Basic Export Map        | `export_markdown(workspace_id: "test-ws", output_dir: "<allowed_root>/test_export", limit: 5)`                     | Outputs `exported_count` matching limit (`5`)                                                                                                        |
| View Exported Node      | Read one of the exported `.md` files in `test_export`                                                              | Validates JSON frontmatter (`mj_id`, `entry_type`, `tags`, `workspace_id`, `source`) generated inside `---` fences                                   |
| Import Dry Run          | `import_markdown(source_dir: "<allowed_root>/test_export", dry_run: true)`                                         | Returns structured counts (`created: 0`, `updated: 5`, `dry_run: true`)                                                                              |
| Create Invalid File     | Create `invalid.md` in an isolated throwaway folder (e.g., `test_export_agg`) with YAML `type: "invalid_type"` (and test JSON `{"entry_type": "invalid_type"}` separately) | Test fixture created without mutating `test-ws`                                                                     |
| Import Aggregated Error | `import_markdown(source_dir: "<allowed_root>/test_export_agg", dry_run: false)`                                    | YAML frontmatter rejects with `code: "AGGREGATE_ERROR"` and `aggregated_errors` (`[{ message, file }]`); JSON invalid `entry_type` rejects with transactional `VALIDATION_ERROR` |
| Path Traversal Defense  | `export_markdown(output_dir: "../../etc/passwd")`, `import_markdown(source_dir: "../../etc/passwd")`               | Structured `PATH_TRAVERSAL` error rejecting `..` and out-of-root paths                                                                               |

### 3. External Tool Orchestration (`import_external`)

| Test                     | Command/Action                                                                                     | Expected Result                   |
| ------------------------ | -------------------------------------------------------------------------------------------------- | --------------------------------- |
| Import External Notion   | `import_external(source_dir: "<allowed_root>/test_export", source_format: "notion", dry_run: true)` | Returns structured count of items |
| Import External Obsidian | `import_external(source_dir: "<allowed_root>/test_export", source_format: "obsidian", dry_run: true)` | Returns structured count of items |
| Import External Logseq   | `import_external(source_dir: "<allowed_root>/test_export", source_format: "logseq", dry_run: true)` | Returns structured count of items |

### 4. Strict Schema & Boundary Validation

| Test                            | Command/Action                                                                                                     | Expected Result                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Blank / wildcard workspace      | Pass `workspace_id: ""` / `"   "` across all 4 IO tools; pass `workspace_id: "*"` to `export_markdown`, `import_markdown`, `import_external` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / wildcard write rejection)                    |
| Missing required / whitespace   | Call `{}` on `export_markdown`, `import_markdown`, `import_external`; pass `output_dir: "   "` / `source_dir: "   "` | Structured `VALIDATION_ERROR` (no raw `-32602` leakage)                                                                   |
| Type mismatches, aliases & keys | Pass `limit: "abc"` / `0` / `5001` (`501` on file IO), `start_date: "2026-02-30"`, `start_date > end_date`, `source_format: "invalid"`, `output_dir` + conflicting `path`, and `unknown_key_xyz: 123` | Every invalid or conflicting call returns structured `VALIDATION_ERROR` without silent alias swallowing                   |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `export_markdown` reliably targets `ALLOWED_IO_ROOTS` directories (refusing `os.tmpdir()` and `..` / out-of-root paths with structured security errors) and generates JSON-frontmattered `.md` files.
- `import_markdown` gracefully executes dry-run detection parsing (`dry_run: true`) and returns structured `AGGREGATE_ERROR` with `aggregated_errors` (`[{ "message": "...", "file": "..." }]`) on file parse failures and `VALIDATION_ERROR` on invalid `entry_type`.
- `import_external` gracefully handles Notion, Obsidian, and Logseq formats parsing and dry runs.
- `StrictWorkspaceIdSchema`, non-whitespace directory paths, conflicting alias rejection, `.strict()` unknown keys, date/calendar checks, and numeric bounds reject invalid inputs with structured `VALIDATION_ERROR` (never raw `-32602`).
- Large JSON exports return `truncated: true` to prevent memory exhaustion when the payload exceeds 5MB (`tests/handlers/io-validation.test.ts`), and all temporary export/import folders are removed.