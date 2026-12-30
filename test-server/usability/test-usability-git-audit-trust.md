# memory-journal-mcp Usability & Hallucination Test: Git Audit Trust

> **This test is optimized for an autonomous agent.**

This prompt instructs you to organically test the structural boundaries, data integrity, and hallucination vectors of Git Audit-Driven Trust operations using direct tool calls. The goal is to explicitly fuzz data schemas and permanently harden the codebase against destructive agent behavior.

## 1. Fuzz Phase

Use the following tools in this test pass:

`get_audit_trust`, `list_audit_runs`, `record_audit_run`

**Instructions:**

- Expect uncoercible/invalid inputs to return a structured `VALIDATION_ERROR` (`{ success: false, error, code, category, suggestion, recoverable }`) rather than unhandled exceptions.
- Pass `use_test_db: true` on every live tool call so `mj-production.db` remains untouched.
- Bind isolated test scope with `workspace_id: "test-ws"` and `project_number: 999` on every tool call (never use `workspace_id: 'default'` or production project numbers).
- Do not perfectly structure your initial calls. Act intuitively as an agent.
- Explicitly test alias mappings and case drift: camelCase/alias keys (`auditKind`, `headSha`, `passCount`, `scopePaths`, `openCounts`, `fixedCounts`, `entryId`, `workspaceId`, `projectNumber`, `model_id`/`modelId`, `auditedAt`, `medium` → `moderate`) on direct MCP calls, plus `scope`, `repo`, `repo_name`, and lowercase/underscore `audit_kind` normalization (which are healed on default direct MCP calls too via `staleness-repo-interceptions.ts` / `audit-trust-schemas.ts`), while short aliases (`kind`, `sha`, `commit`, `passes`) — or all healed aliases when `--no-agent-healing` is active — are expected to be rejected on direct MCP `.strict()` calls.
- Probe monotonic outcome violations (`outcome: "converged"` with `pass_count: 1` or open findings; `outcome: "findings_open"` with zero open findings), cross-workspace/deleted `entry_id` references, `model` control-char/`>128`-char rejections, `get_audit_trust` `scope_paths` vs `paths`, and unsafe `scope_paths`/`paths` (`..`, UNC, ADS `:`, leading `/`).
- Do not try to bypass the sandbox, simply test the API surface.
- **Model Provenance (`model` / `latest_model`)**: Fuzz optional `model` provenance on `record_audit_run` (length/control-char bounds, `"<model>"` and `"<model> (<effort>)"` formats) and verify `by_audit_kind.*.latest_model` surfaces on `get_audit_trust`.
- Note any errors, exceptions, or unexpected behavior.

## 2. Heal Phase

If you encounter any failures, data corruption, or lack of actionable error messages:

1. STOP. Do not just work around the issue in your script.
2. Read the hardening guidelines in the `/mcp-audit` anti-hallucination guide (`references/anti-hallucination-healing.md`).
3. Locate the appropriate file in the codebase (e.g., schemas in `src/handlers/tools/audit-trust-schemas.ts`, proxies in `src/codemode/`, or dispatch logic).
4. Apply the permanent fix. Ensure that both strict validation schemas and MCP relaxed schemas are appropriately hardened.


## 3. Local Verification & Commit

If you made any codebase changes in the Heal Phase:

1. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm exec eslint <modified-files>` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
2. DO NOT perform live server verification. DO NOT pause or wait for a server restart.
3. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "test(usability): optimize tool usage" --impact 0.5 --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm exec eslint <modified-files>` and `pnpm run typecheck` yourself, you are autonomous.
4. Conclude the test and report your findings.

## 4. Continuous Improvement

If during this test you discover a blind spot, a new hallucination vector, or a way to make this very testing prompt more effective, you are encouraged to edit the generator scripts directly to permanently improve the testing apparatus. Commit any prompt improvements alongside your codebase fixes.
