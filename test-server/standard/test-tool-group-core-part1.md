# Re-Test memory-journal-mcp — Core Tool Group

**Scope:** Deterministic verification of the Core tool group (`create_entry`, `get_entry_by_id`, `get_entry_history`, `get_recent_entries`, `list_tags`) against strict error handling constraints.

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
> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call, and pass `workspace_id: "test-ws"`, `project_number: 999` for unregistered `"test-ws"`. Keep `S1–S17` seed fixtures and baseline `18` tags intact: create disposable entries for `create_entry`, soft-delete/history checks, and `entry_type`/`significance_type` healing tests, then permanently delete every disposable entry afterward (`batch_delete_entries(..., permanent: true)` / `delete_entry(..., permanent: true)`).
> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation and host `PreToolUse` guards block `create_entry({})`, `workspace_id: "*"` / `workspace_id: "   "` on `create_entry`, and non-matching JSON schema types (`content: 123`, `workspace_id: 123`). Verify raw MCP `{}` and non-string type mismatches via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/handlers/strict-project-blocking.test.ts`, and `tests/handlers/tool-handler-coverage.test.ts`.

| Tool                 | Happy Path                                                         | Domain Error Test                                                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                     |
| -------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `create_entry`       | Create disposable entry (`workspace_id: "test-ws", project_number: 999`) | `content: ""`, missing `project_number` for `"test-ws"`, `tags: ["   "]` / `["bad\u0001tag"]`, `impact_score: 1.5` (`VALIDATION_ERROR`); `entry_type: "invalid"` & `significance_type: "invalid"` auto-heal under default `agentHealing` (`VALIDATION_ERROR` under `--no-agent-healing`) | `VALIDATION_ERROR` (`zod-sweep` / `tool-handler-coverage`)               | `content: 123` (`stdio-transport`), `pr_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |
| `get_entry_by_id`    | Fetch existing (`entry_id: 1`, `workspace_id: "test-ws", project_number: 999`) | `entry_id: 999999` / soft-deleted entry / mismatched `project_number` (`RESOURCE_NOT_FOUND`); `source: "invalid"` / blank `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `get_entry_by_id({ use_test_db: true })`) | `entry_id: "abc"` (`VALIDATION_ERROR`), `workspace_id: 123` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |
| `get_recent_entries` | Fetch recent (`workspace_id: "test-ws", project_number: 999, limit: 3`) | `limit: 0` / `limit: 501` / `sort_by: "invalid"` / `cursor: "bad-cursor"` / blank `workspace_id: "   "` (`VALIDATION_ERROR`)                         | Should succeed (defaults: `limit: 10`, `sort_by: "timestamp"`)           | `limit: "abc"` / `offset: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                        |
| `get_entry_history`  | Fetch history (`entry_id: 1`, `workspace_id: "test-ws", project_number: 999`) | `entry_id: 999999` / soft-deleted entry (`RESOURCE_NOT_FOUND`); blank `workspace_id: "   "` (`VALIDATION_ERROR`)                                     | `VALIDATION_ERROR` (`zod-sweep` / `get_entry_history({ use_test_db: true })`) | `entry_id: "abc"` (`VALIDATION_ERROR`), `workspace_id: 123` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |
| `list_tags`          | Fetch tags (`workspace_id: "test-ws", project_number: 999` -> 18 tags) | Blank `workspace_id: "   "` (`VALIDATION_ERROR`); valid string `workspace_id: "abc"` succeeds with `count: 0`                                       | Should succeed (defaults)                                                | `project_number: "abc"` / `workspace_id: 123` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)         |

### Specific Domain Checks

- **`create_entry` Healing & Strict Mode**: Under default `agentHealing`, `entry_type: "invalid"` heals to `entryType: "other"` (`tags: ["invalid"]`) and `significance_type: "invalid"` heals to `significanceType: null` (`tags: ["significance:invalid"]`); under `--no-agent-healing`, both reject with structured `VALIDATION_ERROR` listing valid enum values (permanently delete any healed entries created in live tests).
- **`get_entry_by_id` & `get_entry_history` Soft-Delete & Scope**: Soft-deleted entries return `RESOURCE_NOT_FOUND` on both `get_entry_by_id` and `get_entry_history`; `include_relationships: false` omits `relationships`, and fresh entries report `history: []` before update and 1 revision (`revisionId: 1`) after `update_entry`.
- **Numeric Coercion (`get_recent_entries`, `get_entry_by_id`, `get_entry_history`, `list_tags`)**: Passing `"abc"` for `limit`, `entry_id`, or `project_number` returns structured `VALIDATION_ERROR` (NEVER raw `-32602`).

## 2. Integrity & Boundary Testing

| Test                                 | Action                                                                                                           | Verification                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Blank Workspace & Strict Boundaries  | Pass `workspace_id: "   "` / `""` and `unknown_key_xyz: 123` across all 5 core tools (`create_entry` via unit/E2E when blocked by `PreToolUse`), plus unregistered `"test-ws"` without `project_number` on `create_entry` | Every call fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) rather than silently falling back to CWD/`default`. |
| Soft-Delete & Revision Lifecycle     | Run `create_entry` for a disposable entry (`use_test_db: true`), verify `get_entry_history` has 0 revisions, `update_entry`, verify 1 revision (`revisionId: 1`), soft-delete via `delete_entry(permanent: false)`, check `get_entry_by_id` + `get_entry_history`, then `permanent: true` cleanup | Soft-deleted entry returns `RESOURCE_NOT_FOUND` on both tools; permanent cleanup leaves `S1–S17` and baseline `18` tags in `"test-ws"` intact. |
| Pagination, Filters & Tag Parity     | Test `get_recent_entries` (`sort_by: "importance"`, `exclude_tags`, invalid `limit: 0`/`501`/`"abc"`, invalid `cursor`) and `list_tags(workspace_id: "test-ws", project_number: 999)` post-cleanup | Valid calls return expected pages/`importanceScore`; invalid bounds/cursors return `VALIDATION_ERROR`; `list_tags` matches baseline `18` tags. |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Agent reports the Total Token Estimate in the final summary (using `_meta.tokenEstimate` from responses). The tokens tracked should only count the estimated tokens that actually entered the context window.
- All 5 core tools (`create_entry`, `get_entry_by_id`, `get_recent_entries`, `get_entry_history`, `list_tags`) return structured `{ success: false }` handler errors without raw `-32602` leakage.
- Blank/whitespace `workspace_id`, `.strict()` unknown keys, invalid numeric coercions (`"abc"`), and out-of-range bounds reject with structured `VALIDATION_ERROR` across all 5 tools.
- `create_entry` auto-healing (`entry_type: "invalid"`, `significance_type: "invalid"`) vs `--no-agent-healing` strict rejections, plus `get_entry_by_id`/`get_entry_history` soft-delete (`RESOURCE_NOT_FOUND`) and revision history (`0` -> `1`) behave as specified.
- All disposable entries created in `testDb` (`use_test_db: true`) are permanently deleted, leaving `S1–S17` seed entries and baseline `18` tags in `"test-ws"` intact.