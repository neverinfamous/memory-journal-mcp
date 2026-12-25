# Re-Test memory-journal-mcp — Data Integrity & Boundary Testing (Part 1)

**Scope:** Data round-trip fidelity, boundary value behavior, Unicode handling, concurrent-like operations, and implementation bug detection.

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

## Phase 12.1: Data Integrity Verification (Part 1)

> [!NOTE]
> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`create_entry`, `get_entry_by_id`, `update_entry`, `get_entry_history`, `get_recent_entries`, `search_entries`, `search_by_date_range`, `list_tags`, `merge_tags`, `delete_entry`) so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.
> - **Workspace & Project Scope**: Pass `workspace_id: "test-ws"` and `project_number: 999` on every `create_entry` in `"test-ws"` (unregistered `"test-ws"` requires `project_number`), and pass `workspace_id: "test-ws"` on `update_entry`, `get_entry_history`, `merge_tags`, `list_tags`, and `delete_entry` so active `projectRegistry` CWD defaults do not redirect operations away from `"test-ws"`.
> - **Payload Size & HTTP Transport Verification**: When host output-token or repetition guards block emitting `50,000`–`100,001`-character inline strings in Direct MCP calls, verify `50,000`-char acceptance, `50,001`/`100,001`-char `VALIDATION_ERROR` rejections, and `> 1 MB` HTTP `413 Payload Too Large` handling via `tests/e2e/boundary.spec.ts` and `tests/e2e/security.spec.ts`.

### 12.1.1 Round-Trip Fidelity

Create disposable entries (`workspace_id: "test-ws"`, `project_number: 999`) with specific data, then read them back to verify nothing is lost or mutated.

| Test                   | Create Action                                                                                                                                                                                                                     | Read-Back Verification                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| All fields persist     | `create_entry(workspace_id: "test-ws", project_number: 999, content: "RT1", entry_type: "technical_note", tags: ["rt-test"], pr_number: 42, pr_status: "open", workflow_run_id: 100, workflow_name: "CI", workflow_status: "completed", is_personal: false)` | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify every field matches exactly |
| Unicode content        | `create_entry(workspace_id: "test-ws", project_number: 999, content: "日本語テスト 🎉 Ñoño — em dash")`                                                                                                                            | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify content is byte-identical |
| Long content           | `create_entry(workspace_id: "test-ws", project_number: 999, content: <10,000+ char string>)`                                                                                                                                      | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify content length matches |
| 12.6 Bad Expected Version | `update_entry(workspace_id: "test-ws", entry_id: <history_id>, content: "bad version", expected_version: 9999)`                                                                                                                 | Fails with `VERSION_CONFLICT` (version mismatch)                              |
| 12.7 Revision Eviction | Update `<history_id>` 12 times (`workspace_id: "test-ws"`) to produce 12 revisions, then `get_entry_history(workspace_id: "test-ws", entry_id: <history_id>)`                                                                    | Returns ≤10 revisions (oldest evicted). The first two snapshot contents are no longer present. |
| Multiline content      | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Line 1\nLine 2\nLine 3")`                                                                                                                                  | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify newlines preserved |
| HTML-like content      | `create_entry(workspace_id: "test-ws", project_number: 999, content: "<script>alert('xss')</script>")`                                                                                                                           | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — content stored as-is (no sanitization of journal content) |
| Update preserves unset | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Original", tags: ["a","b"])` then `update_entry(workspace_id: "test-ws", entry_id: N, content: "Updated")`                                                  | `get_entry_by_id(workspace_id: "test-ws", entry_id: N)` — tags still `["a","b"]`, only content changed |

### 12.1.2 Boundary Values

> [!NOTE]
> **Payload Limit Details:** `MAX_CONTENT_LENGTH` is **50,000** characters (`> 50,000` returns structured `VALIDATION_ERROR`). The Express HTTP JSON body limit is **1 MB** (`> 1 MB` returns `413 Payload Too Large` over Streamable HTTP `/mcp` with `mcp-session-id`, verified in `tests/e2e/security.spec.ts`), and `50,000` / `50,001` / `100,001`-char content boundaries are automated in `tests/e2e/boundary.spec.ts`.

| Test                   | Command/Action                                                                                   | Expected Result                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Max content length     | `create_entry(workspace_id: "test-ws", project_number: 999, content: <50,000 char string>)` (or `tests/e2e/boundary.spec.ts`) | Entry created successfully (50k chars)                                 |
| Content above max      | `create_entry(workspace_id: "test-ws", project_number: 999, content: <50,001 / 100,001 char string>)` (or `tests/e2e/boundary.spec.ts`) | Structured validation error (`<= 50000 characters`)                    |
| Empty tags array       | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: [])`          | Entry created with empty tags                                          |
| Single-char tag        | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["a"])`       | Entry created — verify tag stored and retrievable via `list_tags(workspace_id: "test-ws")` |
| Max limit on recent    | `get_recent_entries(workspace_id: "test-ws", limit: 500)`                                        | Returns ≤ 500 entries                                                  |
| Over max limit         | `get_recent_entries(workspace_id: "test-ws", limit: 501)`                                        | Structured validation error (`limit: Too big`)                         |
| Negative limit         | `get_recent_entries(workspace_id: "test-ws", limit: -1)`                                         | Structured validation error (`limit: Too small`)                       |
| Limit = 1              | `get_recent_entries(workspace_id: "test-ws", limit: 1)`                                          | Returns exactly 1 entry                                                |
| Search with max limit  | `search_entries(workspace_id: "test-ws", query: "test", limit: 500)`                             | Returns ≤ 500 entries                                                  |
| Date at epoch boundary | `search_by_date_range(workspace_id: "test-ws", start_date: "1970-01-01", end_date: "1970-01-02")` | Returns 0 entries (no crash)                                           |
| Future date range      | `search_by_date_range(workspace_id: "test-ws", start_date: "2099-01-01", end_date: "2099-12-31")` | Returns 0 entries (no crash, no false results)                         |

### 12.1.3 Tag Operations Integrity

| Test                           | Command/Action                                                                                                                                                     | Expected Result                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Merge consolidation count      | Create disposable entries (`workspace_id: "test-ws", project_number: 999`) with `tag-a` / `tag-b`, call `merge_tags(workspace_id: "test-ws", source_tag: "tag-a", target_tag: "tag-b")`, verify `entriesUpdated` | `entriesUpdated` equals the number of entries that had `tag-a`                     |
| Source tag deleted after merge | Create disposable entries (`workspace_id: "test-ws", project_number: 999`) with `old` / `new`, call `merge_tags(workspace_id: "test-ws", source_tag: "old", target_tag: "new")` then `list_tags(workspace_id: "test-ws")` | `"old"` no longer in tag list                                                      |
| Target tag has combined count  | After merge, `list_tags(workspace_id: "test-ws")`                                                                                                                  | `"new"` count equals sum of old source + old target counts                         |
| Case normalization             | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["CamelCase"])`, verify with `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` | Tag is automatically normalized to lowercase `"camelcase"`                         |
| Tag with spaces                | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["tag with spaces"])`                                                           | Entry created and tag retrievable (spaces convert to hyphens: `"tag-with-spaces"`) |
| Duplicate tags in array        | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["dup", "dup"])`                                                                | Entry created — duplicates either deduplicated or stored as-is                     |

---

## Cleanup

After testing, permanently delete all disposable entries created during Phase 12.1 (`delete_entry(workspace_id: "test-ws", entry_id: N, permanent: true, use_test_db: true)`) and verify `list_tags(workspace_id: "test-ws", use_test_db: true)` matches the `18` baseline tags with `S1–S17` intact.

| Cleanup Step       | Command/Action                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| Purge test entries | Call `delete_entry(workspace_id: "test-ws", entry_id: N, permanent: true, use_test_db: true)` for all test IDs |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- All field round-trips preserve data exactly (content, tags, PR fields, workflow fields, project number, isPersonal)
- Unicode, multiline, HTML-like, and long content stored and retrieved correctly
- `update_entry` preserves unset fields (partial update semantics)
- Content length boundaries enforced (`50,000` accepted; `> 50,000` rejected via Direct MCP or `tests/e2e/boundary.spec.ts`)
- Limit boundaries enforced (`1`–`500` accepted, `501` rejected, `-1` rejected)
- Tag merge operations correctly consolidate counts and delete source
- Disposable test entries permanently deleted, leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact