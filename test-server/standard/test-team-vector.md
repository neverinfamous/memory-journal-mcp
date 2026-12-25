
# Re-Test memory-journal-mcp — Team Vector Search

**Scope:** Team semantic/vector search and vector index management (`team_semantic_search`, `team_get_vector_index_stats`, `team_rebuild_vector_index`, `team_add_to_vector_index`), plus strict schema and scope boundary validation.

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


### 14.9 Team Vector Search

> [!NOTE]
> - **Test DB & Seed Isolation**: Pass `use_test_db: true`, `workspace_id: "test-ws"`, and `project_number: 999` on EVERY live Direct MCP call (`team_rebuild_vector_index`, `team_get_vector_index_stats`, `team_semantic_search`, `team_add_to_vector_index`) so `mj-production.db` and `memory-journal-team.db` stay untouched and queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`.
> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `query: 123`, `entry_id: "abc"`, `workspace_id: 123`, `project_number: true`, `tags: 123`, `limit: true`, `similarity_threshold: "abc"`) blocked before transport are verified via `tests/handlers/team-vector.test.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, and `tests/e2e/payloads-team.spec.ts`.

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Rebuild team index      | `team_rebuild_vector_index(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                       | `success: true`, `entriesIndexed >= 0` (`0` when already auto-indexed; `team_get_vector_index_stats` confirms `itemCount > 0`) |
| Team vector stats       | `team_get_vector_index_stats(use_test_db: true)` (plus scoped `workspace_id: "test-ws", project_number: 999`)      | `available: true`, `itemCount > 0`, `modelName`, `dimensions` (and `scopeNote` when scoped)                                   |
| Team semantic query     | `team_semantic_search(workspace_id: "test-ws", project_number: 999, query: "team standup", use_test_db: true)`     | ≥ 1 result with `similarity` score and `source: "team"`                                                                       |
| Team related by ID      | `team_semantic_search(workspace_id: "test-ws", project_number: 999, entry_id: <team_entry_id>, use_test_db: true)` | Semantically similar team entries bypassing query inference (`entryId` in response, excluding `<team_entry_id>` itself)        |
| Team semantic threshold | `team_semantic_search(workspace_id: "test-ws", project_number: 999, query: "team standup", similarity_threshold: 0.5, use_test_db: true)` (plus `hint_on_empty: false` & low-similarity `0.05`) | Fewer results than default threshold (`0.25`); `hint_on_empty: false` suppresses empty-result hint while `< 0.5` hits emit quality-gate `hint` |
| Team add to index       | `team_add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: <team_entry_id>, use_test_db: true)` | `success: true`, `entryId` in response                                                                                        |
| Team add nonexistent    | `team_add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`      | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                                                                |

### 14.9b Strict Schema & Boundary Validation

| Test                           | Command/Action                                                                                                                               | Expected Result                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Blank, wildcard & tenant scope | Pass `workspace_id: ""` / `"   "` across all 4 tools; `workspace_id: "*"` without `project_number` (`team_semantic_search`) or with/without `project_number` (`team_add_to_vector_index`); missing `project_number` for `"test-ws"` (`team_semantic_search`) or for `"default"` / nonexistent entry (`team_add_to_vector_index`); and mismatched `workspace_id: "test-ws", project_number: 5` or `workspace_id: "memory-journal-mcp", project_number: 999` (scoped tools) | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation); `team_rebuild_vector_index` and `team_semantic_search` allow `workspace_id: "*"` when properly scoped, `team_add_to_vector_index` falls back to `entry.projectNumber` on concrete `"test-ws"` hits, and `team_get_vector_index_stats` ignores valid scope alignment |
| Bounds, dates, types & strict  | Pass `unknown_key_xyz: 123` across all 4 tools; `project_number: 0` / `"01"` / `"abc"`; `team_semantic_search` `{}` / `query: "   "` / `> 500` chars / conflicting `q`, `tags: ["a".repeat(101)]`, `limit: 0` / `501`, `similarity_threshold: -0.1` / `1.5`, `entry_id: 0`, `start_date: "2026-02-30"`, inverted dates; `team_add_to_vector_index` `{}` / `entry_id: 0` / `entry_id: "abc"` / `id` alias | Every invalid call returns structured `VALIDATION_ERROR` with zero raw `-32602` leakage (`stdio-transport.spec.ts`, `zod-sweep.spec.ts`); valid string coercions (`"999"`, `"170"`, `"2"`, `"0.5"`) succeed cleanly |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_rebuild_vector_index` returns `success: true` and `entriesIndexed >= 0` (`0` when entries are already auto-indexed; `team_get_vector_index_stats` confirms `available: true`, `itemCount > 0`, `modelName`, and `dimensions`).
- `team_semantic_search` finds semantically similar team entries in `"test-ws"` (`project_number: 999`, `use_test_db: true`) by `query` and `entry_id`, reduces results when `similarity_threshold` increases from `0.25` to `0.5`, suppresses empty-result hints with `hint_on_empty: false`, and emits the quality-gate noise `hint` when best similarity is `< 0.5`.
- `team_add_to_vector_index` indexes valid team entries (`success: true`, `entryId`) and returns `RESOURCE_NOT_FOUND` for missing entry IDs (`999999`).
- `StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, `.describe()` coverage, `.strict()` unknown keys, tag/query/numeric/date bounds, and per-project tenant isolation reject invalid inputs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.