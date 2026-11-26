# Memory Journal MCP - Config Reload Test

This document provides a guided walkthrough for testing the dynamic configuration update capabilities of the memory-journal-mcp server. 
It ensures that the `update_configuration` tool properly updates the configuration state and notifies the client.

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

## Verification Requirements
- Clean test database: `mcp_test_db.db`
- Server running via `pnpm exec tsx src/cli.ts --config ./mcp-config.json`
- An initial configuration file at `./mcp-config.json`

## Setup

Start the server using:
```powershell
pnpm exec tsx src/cli.ts --db data/mcp_test_db.db --config ./mcp-config.json
```

## Step 1: Initial State Inspection

1. Read `memory://briefing` to observe the current instruction level and briefing details.
2. Call `list_tools` to observe the currently available tools (e.g., if `toolFilter: "starter"` is set, only starter tools should appear).

## Step 2: Dynamic Configuration Update

1. Use the `update_configuration` tool to modify the configuration:
   - `instruction_level`: `full`
   - `tool_filter`: `full,-admin` (if starting from something else)
   - `briefing_entries`: `5`
   
**Expected Result**:
- `success: true`
- The server responds with `updated: ["instruction_level", "tool_filter", "briefing_entries"]`.
- The server emits `notifications/resources/updated` for `memory://briefing`.
- The MCP client may automatically re-fetch tools depending on its integration (triggering `tools/list` internally).

## Step 3: Verify Persistence and State

1. Read `memory://briefing` again.
   - You should notice the changes applied dynamically (e.g., the briefing is longer, or instruction level is changed).
2. Call `list_tools` to verify that the tool list now reflects `full,-admin`.
3. Open `./mcp-config.json` in a text editor and verify that the updated fields were persisted accurately to the file.

## Step 4: Verify File Watcher

1. Open `./mcp-config.json` manually and change `briefing_entries` to `10`.
2. Wait a second, then read `memory://briefing` from the MCP client.
3. Verify that the briefing length/count reflects the manual change made directly to the file, proving hot-reload works.

## Step 5: Clean Up

1. Revert changes to `./mcp-config.json` to leave the environment clean for other tests.


## Token Consumption

- Agent reports the Total Token Estimate in the final summary (using `_meta.tokenEstimate` from responses). The tokens tracked should only count the estimated tokens that actually entered the context window.
