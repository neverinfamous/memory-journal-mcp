# memory-journal-mcp Usability & Hallucination Test: Git Analysis

> **This test is optimized for an autonomous agent.**

This prompt instructs you to organically test the structural boundaries, data integrity, and hallucination vectors of Git Analysis operations using direct tool calls. The goal is to explicitly fuzz data schemas and permanently harden the codebase against destructive agent behavior.

## 1. Fuzz Phase

Use the following tools in this test pass:

`analyze_commit_patterns`, `check_entry_staleness`

**Instructions:**

- Pass `use_test_db: true` on every live tool call so `mj-production.db` remains untouched.
- Bind isolated test scope with `workspace_id: "test-ws"` and `project_number: 999` on every tool call (never use `workspace_id: 'default'` or production project numbers).
- Expect uncoercible/invalid inputs to return a structured `VALIDATION_ERROR` (`{ success: false, error, code, category, suggestion, recoverable }`) rather than unhandled exceptions.
- Do not perfectly structure your initial calls. Act intuitively as an agent.
- Try natural, ambiguous scripting (e.g., guessing property names, forgetting `await`, assuming incorrect return types like arrays instead of objects).
- Explicitly test alias mappings if applicable (e.g., passing `keep`, `path`, `q`, `mode`, `text`, `message`, or `description`).
- Fuzz `check_entry_staleness` parameters (`include_downstream_impact`, `transitions_only`, `include_invalidated`) with string/numeric coercions, unknown keys, and missing scope to verify strict validation and structured errors.
- Try to execute MCP Prompts as if they were tools to verify that the server heals this.
- For mutation/destructive tools, call them without expected constraints (like omitting `expected_version`) to test optimistic concurrency and explicit traps.
- Do not try to bypass the sandbox, simply test the API surface.
- **Downstream Impact (`include_downstream_impact` / `impacted_entries`)**: Fuzz `include_downstream_impact` (default `false`, non-boolean rejection, and workspace-isolated 1-hop `impacted_entries` cap when stale/invalidated anchors are found).
- Note any errors, exceptions, or unexpected behavior.

## 2. Heal Phase

If you encounter any failures, data corruption, or lack of actionable error messages:

1. STOP. Do not just work around the issue in your script.
2. Read the hardening guidelines in the `/mcp-audit` anti-hallucination guide (`references/anti-hallucination-healing.md`).
3. Locate the appropriate file in the codebase (e.g., schemas in `src/handlers/tools/schemas/` or `src/handlers/tools/[group]/schemas/`, proxies in `src/codemode/worker-api-proxy.ts`, or dispatch logic).
4. Apply the permanent fix. Ensure that both strict validation schemas and MCP relaxed schemas are appropriately hardened.


## 3. Local Verification & Commit

If you made any codebase changes in the Heal Phase:

1. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm exec eslint <modified-files>` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
2. DO NOT perform live server verification. DO NOT pause or wait for a server restart.
3. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "test(usability): optimize tool usage" --impact 0.5 --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm exec eslint <modified-files>` and `pnpm run typecheck` yourself, you are autonomous.
4. Conclude the test and report your findings.

## 4. Continuous Improvement

If during this test you discover a blind spot, a new hallucination vector, or a way to make this very testing prompt more effective, you are encouraged to edit the generator scripts directly to permanently improve the testing apparatus. Commit any prompt improvements alongside your codebase fixes.
