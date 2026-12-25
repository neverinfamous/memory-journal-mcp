# Re-Test memory-journal-mcp — Data Integrity & Boundary Testing (Part 2)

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

## Phase 12.2: Data Integrity Verification (Part 2)

> [!NOTE]
> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`create_entry`, `get_entry_by_id`, `link_entries`, `delete_entry`, `add_to_vector_index`, `search_entries`, `semantic_search`, `search_by_date_range`, `get_statistics`, `export_entries`, `get_recent_entries`, `list_tags`) so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.
> - **Workspace & Project Scope**: Create disposable entries with `workspace_id: "test-ws"`, `project_number: 999`, and `tags: []` (unregistered `"test-ws"` requires `project_number`, and `tags: []` preserves baseline tag counts). Pass `workspace_id: "test-ws"` on `link_entries`, `get_entry_by_id`, `delete_entry`, `add_to_vector_index`, `search_entries`, `semantic_search`, `search_by_date_range`, `get_statistics`, `export_entries`, `get_recent_entries`, and `list_tags` so active `projectRegistry` CWD defaults do not redirect operations away from `"test-ws"` (which otherwise causes `RESOURCE_NOT_FOUND` on `link_entries` or false `0`-entry passes on empty CWD workspaces in `testDb`).
> - **Client / `PreToolUse` Pre-Validation**: Verify omitted/blank/`"*"` `workspace_id`, `{}` empty payloads, non-string JSON schema mismatches (`from_entry_id: "abc"`, `start_date: 123`, `limit: "abc"`), and `-32602`-free wire boundaries via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/payloads-relationships.spec.ts`, `tests/e2e/payloads-analytics.spec.ts`, `tests/e2e/io-boundaries.spec.ts`, and `tests/handlers/relationship-validation.test.ts`.

### 12.2.1 Relationship Integrity

Create two disposable entries `A` and `B` (`workspace_id: "test-ws"`, `project_number: 999`, `tags: []`), then verify:

| Test                        | Command/Action                                                                                                     | Expected Result                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Link persists after re-read | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: A, to_entry_id: B, relationship_type: "references")` then `get_entry_by_id(workspace_id: "test-ws", entry_id: A)` | `relationships` array includes the link                                |
| Duplicate link detection    | Link `A→B` twice with `workspace_id: "test-ws"` and same `relationship_type: "references"`                         | Second call returns `duplicate: true` (`message: "Relationship already exists"`) |
| Reverse link allowed        | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: B, to_entry_id: A, relationship_type: "references")` after `A→B` exists | Succeeds — reverse direction is a separate relationship                |
| All relationship types      | Link `A→B` (`workspace_id: "test-ws"`) with each type: `references`, `implements`, `blocked_by`, `resolved`, `caused` | All 5 succeed and persist on `get_entry_by_id(workspace_id: "test-ws", entry_id: A)` |
| Link to soft-deleted entry  | Soft-delete `B` (`delete_entry(workspace_id: "test-ws", entry_id: B, expected_version: 1, permanent: false)`), then `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: A, to_entry_id: B)` (and non-duplicate `relationship_type: "evolves_from"`) | Structured error (`RESOURCE_NOT_FOUND`, `Entry not found: B`)          |

### 12.2.2 Search Isolation After Delete

| Test                       | Command/Action                                                                                                     | Expected Result                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| FTS5 isolation             | Create disposable entry `C` (`workspace_id: "test-ws"`, `project_number: 999`, `tags: []`) with unique term, confirm `search_entries(workspace_id: "test-ws", query: "<term>", mode: "fts")` finds it, soft-delete `C`, then search with `mode: "fts"` and `mode: "hybrid"` | Deleted entry does NOT appear in results                               |
| Semantic isolation         | Call `add_to_vector_index(workspace_id: "test-ws", entry_id: C)` and confirm `semantic_search(workspace_id: "test-ws", query: "<content>", similarity_threshold: 0.1)` finds `C`, soft-delete `C`, then re-run `semantic_search` | Deleted entry does NOT appear in semantic results                      |
| Date range isolation       | Confirm `search_by_date_range(workspace_id: "test-ws", start_date: "<YYYY-MM-DD>", end_date: "<YYYY-MM-DD>")` finds `C`, soft-delete `C`, then re-run `search_by_date_range` over date | Deleted entry does NOT appear in date range results                    |
| Permanent delete isolation | Create disposable entry `D` (`workspace_id: "test-ws"`, `project_number: 999`, `tags: []`), call `add_to_vector_index(workspace_id: "test-ws", entry_id: D)`, permanently delete (`delete_entry(workspace_id: "test-ws", entry_id: D, expected_version: 1, permanent: true)`), then search (`search_entries` `fts` & `hybrid`, `semantic_search`, `search_by_date_range`, `get_entry_by_id`) | Entry completely absent from all search methods (`RESOURCE_NOT_FOUND` on `get_entry_by_id`) |

### 12.2.3 Filter Enforcement (Implementation Bug Detection)

> [!CAUTION]
> These tests detect **silent filter ignored** bugs — where a handler accepts filter params but ignores them.

| Test                                 | Command/Action                                                                                                     | Expected Result                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `get_statistics` date filter         | Confirm unfiltered `get_statistics(workspace_id: "test-ws")` has `totalEntries > 0`, then call `get_statistics(workspace_id: "test-ws", start_date: "2099-01-01", end_date: "2099-12-31")` | ⚠️ Returns `totalEntries: 0` with `dateRange`. If returns all, handler ignores date filter |
| `export_entries` tag filter          | Confirm unfiltered `export_entries(workspace_id: "test-ws", format: "json", limit: 5)` returns entries, then call `export_entries(workspace_id: "test-ws", format: "json", tags: ["nonexistent-tag-xyz"], limit: 100)` | Returns `count: 0`, `entries: []`. If returns all, filter is ignored   |
| `export_entries` date filter         | `export_entries(workspace_id: "test-ws", format: "json", start_date: "2099-01-01", limit: 100)`                    | Returns `count: 0`, `entries: []`. If returns all, date filter is ignored |
| `search_by_date_range` with filters  | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", entry_type: "nonexistent_type")` | Structured `VALIDATION_ERROR` rejecting the invalid enum value         |
| `get_recent_entries` personal filter | `get_recent_entries(workspace_id: "test-ws", limit: 100, is_personal: true)` vs `is_personal: false`               | Results are mutually exclusive (`isPersonal: true` vs `isPersonal: false`) |

### 12.2.4 Strict Schema & Boundary Validation

| Test                            | Command/Action                                                                                                     | Expected Result                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Strict keys & workspace scope   | Pass `unknown_key_xyz: 123` to `link_entries`, `export_entries`, `get_recent_entries`, `get_statistics`, `search_by_date_range`, plus `workspace_id: "   "` / `"*"` on `link_entries` | Fails closed with structured `VALIDATION_ERROR` (never raw `-32602`)   |
| Domain, date & length bounds    | Self-loop (`from_entry_id === to_entry_id`), invalid `relationship_type`, `> 2000`-char `description` on `link_entries`; `entry_types: ["nonexistent_type"]` & `limit: 5001` on `export_entries`; `limit: 501` on `get_recent_entries`; inverted dates (`2026-12-31`..`2026-01-01`) across `search_by_date_range`, `get_statistics`, `export_entries` (plus `{}` & non-string types via `stdio-transport.spec.ts` / `zod-sweep.spec.ts`) | Every invalid call returns structured `VALIDATION_ERROR` without `-32602` leakage |

---

## Cleanup

After testing, permanently delete all disposable entries created during Phase 12.2 (`delete_entry(workspace_id: "test-ws", entry_id: N, expected_version: 1, permanent: true, use_test_db: true)`) and verify `list_tags(workspace_id: "test-ws", use_test_db: true)` and `get_recent_entries(workspace_id: "test-ws", limit: 15, use_test_db: true)` confirm `S1–S17` and the `18` baseline tags in `"test-ws"` stay intact.

| Cleanup Step       | Command/Action                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| Purge test entries | Call `delete_entry(workspace_id: "test-ws", entry_id: N, expected_version: 1, permanent: true, use_test_db: true)` for all test IDs |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Soft-deleted entries excluded from FTS5 (`fts` & `hybrid`), semantic, and date range search results
- Permanently deleted entries completely absent from all search methods and `get_entry_by_id`
- Filter enforcement validated (`get_statistics`, `export_entries`, `search_by_date_range`, `get_recent_entries`) — no silent filter ignored bugs
- All relationship types (`references`, `implements`, `blocked_by`, `resolved`, `caused`) persist and are queryable, duplicate/reverse/soft-deleted rules hold, and `.strict()` / numeric / date / length bounds reject invalid inputs with `VALIDATION_ERROR` without `-32602` leakage
- Disposable test entries permanently deleted, leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact