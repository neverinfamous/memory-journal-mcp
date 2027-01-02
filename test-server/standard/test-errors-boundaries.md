# Re-Test memory-journal-mcp — Error Handling & Structured Responses

**Scope:** Prompt handler validation, structured error response verification across all tool groups, and numeric coercion boundary testing.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, follow Zod 4 Standard Schema and safe parsing best practices.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
- Seed data from `test-seed.md` must be present.
- **Test DB Isolation:** Pass `use_test_db: true` on every live tool call (and top-level `mj_execute_code` call) so `mj-production.db` and `memory-journal-team.db` remain untouched.

**Workflow after testing:**

1. Create a plan to fix any issues found or potential improvement opportunities, including changes to `src/constants/instructions/markdown/*.md` (then run `pnpm run generate:instructions`). **Do NOT edit this test prompt file directly.** **If you encounter parameter or tool hallucinations during testing, intercept them gracefully in the server code (e.g., `src/server/mcp-server/tool-registration/call-interceptor-helpers.ts` or `src/codemode/normalizers/`) so future agents succeed automatically.**
2. Use `test-server/tool-reference.md` and `test-server/scripts/tool-map.json` as sources of truth and ensure fixes comply with MCP protocol and schema best practices.
3. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm exec eslint <modified-files>` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
   - DO NOT perform live server verification. DO NOT wait for a server restart. DO NOT pause or send a message asking the user to refresh the server.
4. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "type(scope): message" --impact <0.1-1.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm exec eslint <modified-files>` and `pnpm run typecheck` yourself, you are autonomous.
5. Provide a very brief final summary. If any disposable GitHub test project was created via `create_github_project` or `mj.github.createGithubProject`, include a prominent **GitHub UI Cleanup Reminder** listing its `title`, `#projectNumber`, and `url` so the user can delete it in the GitHub UI.
---

## Phase 11: Error Handling (Part 2)

### 11.3 Numeric Coercion Boundaries

The Dual-Schema pattern allows `.optional()` on the SDK-facing schema. Verify that type mismatches either coerce gracefully or return structured errors — **never raw `-32602`**.

| Test                  | Input                                                         | Expected Result                                                      |
| --------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------- |
| String limit (core)   | `get_recent_entries(workspace_id: "test-ws", limit: "abc")`         | `VALIDATION_ERROR`: structured, not raw `-32602`                     |
| String limit (search) | `search_entries(workspace_id: "test-ws", query: "x", limit: "abc")`         | `VALIDATION_ERROR`: structured, not raw `-32602`                     |
| String weight         | `search_entries(workspace_id: "test-ws", query: "x", fts_weight: "abc")`    | `VALIDATION_ERROR`: structured, not raw `-32602`                     |
| Float weight          | `search_entries(workspace_id: "test-ws", query: "x", fts_weight: 1.5)`      | Success — float is valid for weight multipliers                      |
| String id       | `get_entry_by_id(workspace_id: "test-ws", entry_id: "abc")`         | `VALIDATION_ERROR`: structured, not raw `-32602`                     |
| String threshold      | `semantic_search(query: "x", similarity_threshold: "abc")`    | `VALIDATION_ERROR`: structured, not raw `-32602`                     |
| Negative limit        | `get_recent_entries(workspace_id: "test-ws", limit: -1)`            | `VALIDATION_ERROR`: min boundary enforced (`>=1`)                    |
| Zero limit            | `get_recent_entries(workspace_id: "test-ws", limit: 0)`             | `VALIDATION_ERROR`: min boundary enforced (`>=1`)                    |
| Float id        | `get_entry_by_id(workspace_id: "test-ws", entry_id: 1.5)`           | `VALIDATION_ERROR`: non-integer rejected                             |
| Boolean where string  | `create_entry(workspace_id: "test-ws", content: true)`              | `VALIDATION_ERROR`: structured, not raw `-32602`                     |
| Array where string    | `create_entry(workspace_id: "test-ws", content: ["array"])`         | `VALIDATION_ERROR`: structured, not raw `-32602`                     |

> [!NOTE]
> Under MCP SDK 1.29+ with strict Zod integration, the two ⚠️ findings (boolean and array coercion) now properly throw `VALIDATION_ERROR` rather than silently coercing. The new strict behavior, along with team-scoped permission rejections, is verified automatically via `tests/e2e/boundary.spec.ts` and `tests/e2e/stdio-transport.spec.ts`.

### 11.4 Empty Parameter (`{}`) Sweep — Critical Tools

Ensure that submitting empty parameters gracefully returns structured validation errors without crashing the server or returning `-32602`.

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Empty create | `create_entry` (no arguments) | `VALIDATION_ERROR`: content required |
| Empty search | `search_entries` (no arguments) | `VALIDATION_ERROR`: requires either a query string or at least one filter (e.g. `workspace_id: "test-ws"` succeeds with defaults `limit: 10`; `limit: 0` returns `VALIDATION_ERROR`) |
| Empty semantic | `semantic_search` (no arguments) | `VALIDATION_ERROR`: query required |
| Empty update | `update_entry` (no arguments) | `VALIDATION_ERROR`: entry_id required |
| Empty delete | `delete_entry` (no arguments) | `VALIDATION_ERROR`: entry_id required |
| Empty team create | `team_create_entry` (no arguments) | `VALIDATION_ERROR`: workspace_id/content required |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Numeric coercion boundary violations (e.g. string for limit) return structured `VALIDATION_ERROR` rather than raw `-32602`.
- Float values allowed for weights, but rejected for integer IDs.
- Empty parameter calls gracefully return structured `VALIDATION_ERROR`.

