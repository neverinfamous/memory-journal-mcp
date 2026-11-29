# Re-Test memory-journal-mcp — Resources

**Scope:** Static MCP resources (core + alias endpoints — happy path + error paths). See `test-resources-template.md` for template resources.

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

## Phase 10: All Resources

### 1.1 Static Resources

| Resource          | URI                                    | Test                                                                                                                                |
| ----------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Briefing          | `memory://briefing`                    | Returns pre-formatted Markdown string containing a dense 2-column context table                                |
| Instructions      | `memory://instructions`                | Full server instructions — verify it references enabled tools (up to 109) and key resources                                      |
| Recent entries    | `memory://recent`                      | Read, verify 10 entries with typed fields                                                                                           |
| Significant       | `memory://significant`                 | Verify entries have `importance`, sorted by importance (primary), timestamp (secondary)                                             |
| Significant order | `memory://significant`                 | Compare adjacent entries: `entries[0].importance >= entries[1].importance` etc.                                                     |
| Health            | `memory://health`                      | Shows DB stats, tool filter status, vector index health                                                                             |
| GitHub status     | `memory://github/status`               | Compact JSON with repo, branch, CI, issues, PRs, Kanban summary (includes milestones)                                               |
| GitHub milestones | `memory://github/milestones`           | Open milestones with completion percentages                                                                                         |
| Actions recent    | `memory://actions/recent`              | Recent workflow runs (verify graceful output when no workflow entries exist)                                                        |
| Team recent       | `memory://team/recent`                 | Author-enriched entries, `source: "team"`, `count`                                                                                  |
| Team statistics   | `memory://team/statistics`             | `configured: true`, `authors` array with `{ author, count }`, `source: "team"`                                                      |
| Help index        | `memory://help`                        | Lists all tool groups with counts, descriptions, and `totalTools`                                                                   |
| Graph neighborhood| `memory://graph`                       | Summary of recent 14-day relationships, node degrees, and unlinked entry IDs                                                        |
| Repo map          | `memory://repo-map`                    | Directory tree, live file counts, cached git recency, and SQLite entry anchors                                                      |
| Tools catalog     | `memory://tools/available`             | Runtime summary of active tool filter state and currently enabled tools                                                             |
| Rules             | `memory://rules`                       | Rules file content (requires `RULES_FILE_PATH`); throws `-32602` `InvalidParams` when not set                                     |
| Workflows         | `memory://workflows`                   | Workflow summary (requires `MEMORY_JOURNAL_WORKFLOW_SUMMARY` or `--workflow-summary`); throws `-32602` `InvalidParams` when not set |
| Skills            | `memory://skills`                      | Indexed skills listing (bundled shipped skills + user-configured skills via `SKILLS_DIR_PATH`) |
| Metrics summary   | `memory://metrics/summary`             | Session metrics: tool calls, token estimates, cache hits, uptime                                                                    |
| Metrics tokens    | `memory://metrics/tokens`              | Token breakdown: per-tool token usage and totals                                                                                    |
| Metrics system    | `memory://metrics/system`              | System metrics: memory usage, database stats, vector index health                                                                   |
| Metrics users     | `memory://metrics/users`               | Per-user metrics (when multi-user sessions active)                                                                                  |
| Metrics latency   | `memory://metrics/latency`             | Per-tool latency percentiles (p50/p95/p99) with min/max bounds                                                                      |
| Metrics resources | `memory://metrics/resources`           | Resource read telemetry (counts, error rates, timestamps) per accessed URI                                                          |
| Audit log         | `memory://audit`                       | Last 50 audit entries with tool name, timestamp, and result                                                                         |
| Insights digest   | `memory://insights/digest`             | Cross-project digest snapshot (throws `-32603` `InternalError` when no digest is available)                                         |
| Insights team     | `memory://insights/team-collaboration` | Team collaboration matrix with `authorActivity` and `impactFactor` (throws `-32603` `InternalError` when `TEAM_DB_PATH` is not configured) |
| Project staleness | `memory://staleness`                   | Overview of staleness across all projects                                                                                           |

### 1.1b Static Alias Resources (9 aliases — 36 static total)

| Alias URI                    | Canonical Target              | Verification                                                    |
| ---------------------------- | ----------------------------- | --------------------------------------------------------------- |
| `memory://journal/recent`    | `memory://recent`             | Resolves recent entries payload identically                     |
| `memory://journal/briefing`  | `memory://briefing`           | Resolves briefing Markdown table identically                    |
| `memory://journal/repo-map`  | `memory://repo-map`           | Resolves repo map payload identically                           |
| `memory://entries/recent`    | `memory://recent`             | Resolves recent entries payload identically                     |
| `memory://status`            | `memory://health`             | Resolves server health stats identically                        |
| `memory://server`            | `memory://health`             | Resolves server health stats identically                        |
| `memory://tools`             | `memory://help`               | Resolves tool group help index identically                      |
| `memory://agent-id`          | `memory://agent-context/default` | Resolves sticky/active session context cleanly               |
| `memory://agent-context`     | `memory://agent-context/default` | Resolves sticky/active session context cleanly               |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Agent reports the Total Token Estimate in the final summary (using `_meta.tokenEstimate` from responses).
- All static MCP resources return expected `mimeType`, structured data/markdown, and graceful unconfigured responses.

