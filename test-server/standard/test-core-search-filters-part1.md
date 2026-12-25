# Re-Test memory-journal-mcp - Text Search Filters & Metadata

**Scope:** Search filters, date range, cross-DB merging, and pagination.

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
## Filters

> [!NOTE]
> - Use a disposable archived entry (`workspace_id: "test-ws"`, `project_number: 999`, containing `"test"`, `is_archived: true`) to verify `include_archived: false` vs `true` while keeping `S1–S17` intact, then permanently delete it afterward.
> - When `projectRegistry` is active, pass `project_number: 999` alongside `workspace_id: "test-ws"` on `search_entries` / `search_by_date_range` to enable cross-DB team merging (`source: 'team'`, `alsoInTeam`).

| Test                  | Command/Action                                                                                                      | Expected Result                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Filter by issue       | `search_entries(workspace_id: "test-ws", issue_number: 44)`                                                               | Returns entries linked to issue #44                                                                                                                                                           |
| Filter by PR status   | `search_entries(workspace_id: "test-ws", pr_status: "merged")`                                                            | Returns entries with `pr_status: "merged"`                                                                                                                                                     |
| Filter by workflow    | `search_entries(workspace_id: "test-ws", workflow_run_id: <N>)`                                                           | Returns entries linked to workflow run                                                                                                                                                        |
| Filter by project     | `search_entries(workspace_id: "test-ws")`                                                                                 | Returns entries linked to workspace test-ws                                                                                                                                                          |
| Filter by isPersonal | `search_entries(workspace_id: "test-ws", query: "test", is_personal: true)`                                               | Only personal entries returned                                                                                                                                                                |
| Filter by tags        | `search_entries(workspace_id: "test-ws", tags: ["testing"])`                                                              | Only entries with "testing" tag returned (S6, S9)                                                                                                                                             |
| Filter by entry_type  | `search_entries(workspace_id: "test-ws", entry_type: "planning")`                                                         | Only entries with entry_type "planning" returned (S6, S13)                                                                                                                                    |
| Filter by date        | `search_entries(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31")`                               | Results constrained to the specified date range                                                                                                                                               |
| Filter by anchor_path | `search_entries(workspace_id: "test-ws", anchor_path: "src/auth/", exclude_invalidated_anchors: true)`                    | Returns only entries with non-invalidated anchors under `src/auth/` (case-insensitive, backslash-normalized prefix match)                                                                     |
| Filter by trust/valid | `search_entries(workspace_id: "test-ws", min_trust_score: 0.7, validation_status: "passed")`                              | Returns only entries with `trustScore >= 0.7` and `validationStatus === "passed"`                                                                                                             |
| Filter by session_id  | `search_entries(workspace_id: "test-ws", session_id: "<known-session-id>")`                                               | Returns only entries created with that explicit `session_id`                                                                                                                                  |
| Date range + type     | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", entry_type: "planning")` | Only "planning" entries in date range                                                                                                                                                         |
| Date range + tags     | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", tags: ["testing"])`      | Only entries with "testing" tag in date range (S6, S9)                                                                                                                                        |
| Date range + personal | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", is_personal: true)`      | Only personal entries in date range                                                                                                                                                         |
| Date range + project  | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31")`                         | Only workspace test-ws entries in date range                                                                                                                                                         |
| Inverted date range   | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-12-31", end_date: "2026-01-01")`                         | Returns `{ success: false, error: "Invalid date range: start_date (...) is after end_date (...)", code: "VALIDATION_ERROR", suggestion: "Ensure start_date is before or equal to end_date" }` |
| Query too long        | `search_entries(workspace_id: "test-ws", query: "a".repeat(300))`                                                         | Returns `{ success: false, error: "..." }` with Zod validation hint                                                                                                                           |
| Importance sort       | `search_entries(workspace_id: "test-ws", query: "architecture", sort_by: "importance")`                                   | Results sorted by `importanceScore` DESC with `importanceScore` field on every entry                                                                                                          |
| Importance sort rcnt  | `get_recent_entries(workspace_id: "test-ws", limit: 5, sort_by: "importance")`                                            | Results sorted by `importanceScore` DESC with `importanceScore` field on every entry                                                                                                          |
| Importance sort date  | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", sort_by: "importance")`  | Results sorted by `importanceScore` DESC with `importanceScore` field on every entry                                                                                                          |
| Default no overhead   | `get_recent_entries(workspace_id: "test-ws", limit: 5)` / `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31")` | No `importanceScore` field present on entries (default `sort_by: 'timestamp'`; `search_entries` always attaches `importanceScore`)                                                        |
| Search (archived off) | `search_entries(workspace_id: "test-ws", query: "test", include_archived: false)` (or omit)                              | Excludes archived entries from FTS/semantic results                                                                             |
| Search (archived on)  | `search_entries(workspace_id: "test-ws", query: "test", include_archived: true)`                                              | Returns archived entries alongside active entries in results                                                                   |
| Search date range arch | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", include_archived: true)` | Returns archived entries matching date range                                                                                  |
| Search cursor pag.     | `search_entries(workspace_id: "test-ws", query: "test", limit: 2)`                                                        | Returns 2 matching entries and a non-empty `next_cursor` string                                                                |
| Search cursor pag. rd  | `search_entries(workspace_id: "test-ws", query: "test", limit: 2, cursor: "<next_cursor>")`                              | Returns next page of matching results sequentially                                                                              |
| Search highlights      | `search_entries(workspace_id: "test-ws", query: "architecture", include_highlights: true)`                                | Results include `highlights` snippet array for FTS match                                                                        |
| Search facets          | `search_entries(workspace_id: "test-ws", query: "architecture", include_facets: true)`                                    | Results include `facets` object with `tags` and `entryTypes` distributions                                                      |
| Hybrid search weights  | `search_entries(workspace_id: "test-ws", query: "architecture", mode: "hybrid", fts_weight: 2.0, semantic_weight: 0.5)`   | Executes successfully without validation errors and returns results                                                             |
| True phrase quotes     | `search_entries(workspace_id: "test-ws", query: "\"exact match\" \"other phrase\"", mode: "fts")`                         | Executes successfully without SQLite syntax errors (balanced quotes preserved)                                                  |

> [!NOTE]
> **Cross-DB Search Behavior:** When a team DB is present, per-DB queries fetch `limit × 2` (capped at 500) to prevent BM25 ranking in one DB from silently dropping entries before the cross-DB merge. The user's requested `limit` is applied after merging.

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `search_entries` with `mode: 'auto'` routes both questions and 3+ word multi-term queries to `hybrid (auto)` via Reciprocal Rank Fusion
- `search_entries` `mode: 'fts'` phrase, prefix, and boolean operators work correctly
- `search_entries` cascades cleanly through `fts` → `trigram` → `fts_relaxed` → `like` and surfaces `matchStrategy`
- `search_entries` gracefully falls back to fuzzy Levenshtein matching when `fuzzy_match` is true and FTS yields zero results
- `search_entries` filters work: `issue_number`, `pr_status`, `workflow_run_id`, `workspace_id`, `is_personal`, `tags`, `entry_type`, `start_date`, `end_date`, `anchor_path`, `exclude_invalidated_anchors`, `min_trust_score`, `validation_status`, `session_id`
- `search_by_date_range` filters work: `entry_type`, `tags`, `is_personal`, `workspace_id`
- `search_by_date_range` rejects non-YYYY-MM-DD date strings with structured errors
- `search_entries` rejects queries exceeding 250 characters with structured Zod errors
- Cross-DB merging includes `source: 'personal' | 'team'` marker
- `search_entries` with `sort_by: 'importance'` returns entries with `importanceScore` field sorted descending
- `get_recent_entries` with `sort_by: 'importance'` returns entries with `importanceScore` field sorted descending
- `search_by_date_range` with `sort_by: 'importance'` returns entries with `importanceScore` field sorted descending
- Default `sort_by` (timestamp) produces zero overhead on `get_recent_entries` and `search_by_date_range` — no `importanceScore` field present (`search_entries` always attaches `importanceScore`)
- `search_entries` and `search_by_date_range` correctly respect the `include_archived` filter
- Keyset cursor pagination (`cursor` & `next_cursor`) works reliably across FTS, semantic, and date range search modes
- `search_entries` with `include_highlights: true` returns snippets with FTS query terms highlighted
- `search_entries` with `include_facets: true` returns aggregate tag and entry-type distribution counts
- Hybrid mode properly supports `fts_weight` / `semantic_weight` (`ftsWeight` / `semanticWeight`) dynamic biasing multipliers
- FTS query parser safely preserves balanced double-quotes for true phrase matching without crashing
- `exact_match: true` successfully maps to `fuzzy_match: false` resulting in exact matching
- `exact_match: false` successfully maps to `fuzzy_match: true` resulting in Levenshtein matching

