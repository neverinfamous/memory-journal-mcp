# Memory Journal MCP - Config Reload Test (Code Mode)

This document provides a guided walkthrough for testing the dynamic configuration update capabilities of the memory-journal-mcp server using Code Mode.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use codemode directly for all tests, NOT the terminal or scripts!**
- Code Mode is included in all tool filtering presets by default.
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

## Verification Requirements
- Seeded test database (`mcp_test_db.db` via `use_test_db: true` with `workspace_id: "test-ws"`, `project_number: 999`; note `update_configuration` updates the running server's live `ConfigManager` globally regardless of `use_test_db`).
- Server running with Code Mode enabled. Calling `mj.admin.updateConfiguration(...)` inside `mj_execute_code` requires `--codemode-internal-full-access` (`codemodeInternalFullAccess: true`); otherwise `update_configuration` is stripped/blocked inside Code Mode (`PERMISSION_DENIED`) and must be called via the host MCP tool `update_configuration` directly.
- Disk persistence only occurs when the server was launched with `--config <path>` (or `MEMORY_JOURNAL_CONFIG`); otherwise `ConfigManager` applies updates in-memory only.

## Step 1: Execute Config Update via Code Mode

Use `mj_execute_code` (with `use_test_db: true`) to call `update_configuration` programmatically (when `--codemode-internal-full-access` is enabled; otherwise call the host `update_configuration` MCP tool directly):

```javascript
const result = await mj.admin.updateConfiguration({
  briefing_graph: false,
  tool_filter: 'core,search',
  briefing_entries: 5
});
return result;
```

**Expected Result**:
- The tool executes successfully.
- `result.success` is true.
- `result.updated` array contains `briefing_graph`, `tool_filter`, and `briefing_entries`.

## Step 2: Verify Internal Configuration Changes

Read `memory://briefing` and `memory://health` natively using the host MCP client (outside of Code Mode, as Code Mode restricts direct resource reads) and verify:
- `memory://briefing` `Latest:` shows up to 5 entries (`briefing_entries: 5`), graph pivots (`↔N` entry degrees, `→#id` commit refs, `Unlinked`, `Active threads`, `Decision conflicts`, `Stale anchors`) are omitted in favor of the legacy `Graph` stats row (`briefing_graph: false`), and direct tool hints (e.g., `(view: get_entry_by_id)`) reflect enabled `core` tools.
- `memory://health` confirms `toolFilter.filterString === "core,search"` (`enabledCount: 18`).

## Step 3: Verify Persistence

If the server was started with an explicit non-secret test `--config <path>` file (see `mcp-config-example.json` / `memory-journal-config-example.json` templates; `./mcp-config.json` does not exist by default), use `read_file` from the host environment to confirm `toolFilter`, `briefingEntries`, and `briefingGraph` were persisted by `ConfigManager`. (If running in-memory without `--config`, or against a restricted host config file, verify persistence via `tests/unit/config-and-project-tools.test.ts` instead.)

*(Note: Direct `require('fs')` is blocked by Code Mode security validation (`SECURITY_VIOLATION`), and auto-healed `const fs = require('fs')` binds to the virtual `safeFsShim` which reads only `context.content` or `""`, never host disk, so disk verification must be performed natively when applicable.)*

## Step 4: Restore Baseline Configuration

Restore the live server configuration back to baseline and verify `memory://health` confirms `toolFilter.filterString === "codemode"`:

```javascript
return await mj.admin.updateConfiguration({
  briefing_graph: true,
  tool_filter: 'codemode',
  briefing_entries: 10
});
```

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `mj.admin.updateConfiguration` updates `tool_filter`, `briefing_entries`, and `briefing_graph` dynamically and returns them in `result.updated`.
- `memory://briefing` reflects `briefing_entries: 5` and omits graph pivots when `briefing_graph: false`.
- `memory://health` confirms `toolFilter.filterString === "core,search"` (`enabledCount: 18`) and baseline `tool_filter: "codemode"` is restored afterward.
