# Memory Journal MCP - Config Reload Test

This document provides a guided walkthrough for testing the dynamic configuration update capabilities of the memory-journal-mcp server. 
It ensures that the `update_configuration` tool properly updates the configuration state and notifies the client.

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

## Verification Requirements
- Seeded test database (`mcp_test_db.db` via `use_test_db: true` with `workspace_id: "test-ws"`, `project_number: 999`; note `update_configuration` updates the running server's live `ConfigManager` globally regardless of `use_test_db`).
- Disk persistence and file-watcher hot-reload apply only when the server is launched with `--config <path>` (or `MEMORY_JOURNAL_CONFIG`); otherwise `ConfigManager` applies updates in-memory only (`./mcp-config.json` does not exist by default; see `mcp-config-example.json` / `memory-journal-config-example.json` templates).
- **NEVER modify host `mcp_config.json` or `memory-journal.config.json`.** Verify disk persistence and file-watcher hot-reload via an isolated temporary `--config` file or `tests/unit/config-and-project-tools.test.ts` + `tests/e2e/config-parsing.spec.ts`.

## Step 1: Initial State Inspection

1. Read `memory://briefing` to observe the initial briefing entries (`Latest:`) and graph pivots.
2. Read `memory://health` (and inspect `tools/list` where supported) to confirm the baseline `toolFilter` (`filterString`, `enabledCount`, `totalCount`).

## Step 2: Dynamic Configuration Update & Validation

1. Call `update_configuration` directly with `{ use_test_db: true, briefing_graph: false, briefing_insights: false, tool_filter: "full,-admin", briefing_entries: 5 }`.

**Expected Result**:
- `success: true`
- `updated` contains `tool_filter`, `briefing_entries`, `briefing_graph`, and `briefing_insights`.
- The server emits `notifications/resources/updated` for `memory://briefing` and `notifications/tools/list_changed` / `notifications/resources/list_changed`.

2. Validate strict Zod & boundary rejections on `update_configuration`:
   - Unknown key (e.g. `unknown_key_xyz: 123`) -> `VALIDATION_ERROR`
   - Out-of-range `briefing_entries` (`-1` and `101`) -> `VALIDATION_ERROR`
   - Read-only wildcard `workspace_id: "*"` -> `VALIDATION_ERROR`
   - Non-positive `project_number: 0` -> `VALIDATION_ERROR`
   - Empty update (`{ use_test_db: true }`) -> `success: true`, `updated: []` with warning

## Step 3: Verify Runtime State & Filter Enforcement

1. Read `memory://briefing` again:
   - `Latest:` shows up to 5 entries (`briefing_entries: 5`), and graph pivots (`↔N` entry degrees, `Unlinked (14d)`, `Active threads`, `Decision conflicts`, `Stale anchors`) are omitted in favor of the legacy `Graph` row (`briefing_graph: false`).
2. Read `memory://health` (and re-inspect `tools/list` where supported):
   - Confirms `toolFilter.filterString === "full,-admin"` (`enabledCount: 99` out of `117`, since `update_configuration` stays always enabled).
3. Call an excluded `-admin` tool directly (e.g. `list_projects({ use_test_db: true })`):
   - Fails with `TOOL_DISABLED` (`Tool 'list_projects' is disabled by the active --tool-filter configuration.`).

## Step 4: Verify Disk Persistence & File Watcher

1. When testing against an isolated temporary `--config <path>` file (never host `mcp_config.json` or `memory-journal.config.json`), confirm `toolFilter`, `briefingEntries`, and `briefingGraph` persisted to disk, edit `briefingEntries` to `10` externally, wait for hot-reload, verify `memory://briefing` reflects the update, and clean up the temporary config file.
2. In live host sessions without a disposable `--config` file, verify disk persistence and rapid external file-watcher hot-reload via `tests/unit/config-and-project-tools.test.ts` and `tests/e2e/config-parsing.spec.ts`.

## Step 5: Restore Baseline Configuration

1. Restore the live server back to baseline by calling `update_configuration({ use_test_db: true, briefing_graph: true, briefing_insights: true, tool_filter: "full", briefing_entries: 10 })`.
2. Read `memory://health` (`toolFilter.filterString === "full"`, `enabledCount: 117`) and `memory://briefing` (10 entries, graph pivots active), and call `list_projects({ use_test_db: true })` to confirm `-admin` tools are re-enabled.

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `update_configuration` applies `tool_filter`, `briefing_entries`, `briefing_graph`, and `briefing_insights` dynamically and rejects invalid/out-of-range inputs with `VALIDATION_ERROR`
- `memory://briefing` reflects `briefing_entries: 5` and legacy `Graph` row when `briefing_graph: false`
- `memory://health` confirms `toolFilter.filterString === "full,-admin"` (`enabledCount: 99`) and excluded admin tools fail with `TOOL_DISABLED`
- Disk persistence and file-watcher hot-reload verified safely (via isolated temp `--config` or `tests/unit/config-and-project-tools.test.ts` + `tests/e2e/config-parsing.spec.ts`, without touching host config files)
- Baseline configuration (`tool_filter: "full"`, `briefing_graph: true`, `briefing_insights: true`, `briefing_entries: 10`) restored and verified via `memory://health` (`enabledCount: 117`)