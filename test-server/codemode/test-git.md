# Code Mode Re-Test — Git History Mining

**Scope:** 9 git history, staleness, and audit-trust tools executed exclusively through `mj_execute_code`.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, follow Zod 4 Standard Schema and safe parsing best practices.
- Confirm MCP server instructions were auto-received before starting.
- **Use codemode directly for all tests, NOT the terminal or scripts!**
- Code Mode is included in all tool filtering presets by default.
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

## Phase 14: Git Integration Code Mode

> **Scope & Payload Notes:**
> - **Repository Scope:** The 5 git history tools, `checkEntryStaleness`, and the 3 audit-trust tools (`recordAuditRun`, `getAuditTrust`, `listAuditRuns`) require a registered repository workspace (e.g., `workspace_id: "memory-journal-mcp", project_number: 5`, or `repo: "memory-journal-mcp"`). By contrast, `test-seed.md` seed entries reside in unregistered `workspace_id: "test-ws"` (`project_number: 999`), which has no registered repository path.
> - **Mutating Check:** `mj.git.checkEntryStaleness` and `mj.git.recordAuditRun` mutate SQLite state (`readOnlyHint: false`), so both are omitted when `mj_execute_code` runs with `readonly: true` (while `mj.git.getAuditTrust` and `mj.git.listAuditRuns` remain available).
> - **100KB Output Limit:** On `memory-journal-mcp`, `searchCommits({ query: "initial" })` (~112KB), `getUnreleasedCommits({ summary: true })` (~215KB at 100 commits), and `getUnreleasedCommits({})` (~301KB) exceed the default 100KB serialization cap if returned unaggregated. Pass `summary: true` (sufficient for `searchCommits`), a smaller `maxCount` (e.g. `maxCount: 20` on `getUnreleasedCommits`), `max_result_size: 524288`, or summarize inside Code Mode.

| Test                  | Code Execution snippet                                                                 | Expected Result                                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Get commit history    | `mj.git.getCommitHistory({ maxCount: 5 })`                                             | Returns last 5 commits (in registered repo scope)                                                                                                    |
| Search commits        | `mj.git.searchCommits({ query: "initial", summary: true })`                            | Returns commits matching `"initial"` (omit `summary: true` only with `max_result_size: 524288` or small `maxCount`)                                   |
| Get release info      | `mj.git.getReleaseInfo({ ref: "v9.1.0" })` (or `{}` for `HEAD`)                        | Returns up to 10 commits at `ref` (defaults to `HEAD` when omitted; pass latest SemVer tag from `getUnreleasedCommits` for a release)                |
| Get unreleased commits| `mj.git.getUnreleasedCommits({ summary: true, maxCount: 20 })`                         | Returns `changelog.latestTag` and unreleased commits since the latest SemVer tag (omitting `maxCount` hits ~215KB/100 commits on `memory-journal-mcp`; pass `max_result_size: 524288` for full list) |
| Analyze commit pattern| `mj.git.analyzeCommitPatterns({ maxCount: 30 })`                                       | Returns commit analytics under `analysis` (`totalCommits: 30`, `byType`, `byAuthor`, `byCategory`, `totalInsertions`, `totalDeletions`, `totalImpact`) |
| Check entry staleness | Create throwaway anchored entry in `memory-journal-mcp`, run `mj.git.checkEntryStaleness({ entry_id, include_downstream_impact: true, transitions_only: true })`, batch `mj.git.checkEntryStaleness({ workspace_id: "memory-journal-mcp", project_number: 5, entry_ids: [entry_id] })`, `mj.git.checkEntryStaleness({ workspace_id: "memory-journal-mcp", project_number: 5, status_filter: "pending", limit: 3 })` (`"stale"`/`"all"`), then `mj.admin.deleteEntry({ entry_id, permanent: true })` (plus `{ entry_id: 1, workspace_id: "*" }`) | Evaluates anchor statuses (`valid` / `stale` / `invalidated`, returning `summary` `{ checked, changed, invalidated, errors, unchangedOmitted }` and omitting unchanged rows when `transitions_only: true`, plus surfacing 1-hop `impacted_entries` when `include_downstream_impact: true`); `{ entry_id: 1 }` fails in `test-ws` (no repo path) and skips cleanly under `workspace_id: "*"` (`skippedWorkspaces: ["test-ws"]`) |
| Record audit run      | Fetch `headSha = (await mj.git.getCommitHistory({ maxCount: 1 })).commits[0].commit`, then `mj.git.recordAuditRun({ workspace_id: "memory-journal-mcp", project_number: 5, audit_kind: "code-quality", head_sha: headSha, pass_count: 2, outcome: "converged", model: "Gemini 4 Neon (Medium)" })` (plus built-in domain slug `test-audit` / `dynamic-test` / `fuzz-test` auto-inferred `tier: "domain"` with `outcome: "findings_open", pass_count: 1, open_counts: { medium: 1 }` → `moderate`) | Persists verified `audit_runs` row (`id`, canonical 40-char `head_sha`, `tier: "core"` or `"domain"`, `scope_paths: ["*"]`, `model: "Gemini 4 Neon (Medium)"`) in isolated `use_test_db: true` SQLite DB |
| Get audit trust       | `mj.git.getAuditTrust({ workspace_id: "memory-journal-mcp", project_number: 5, paths: ["package.json"] })` | Computes deterministic SHA-ancestry trust score (`trust_score`, `baseline_score: 0.25`, `by_audit_kind.*.latest_model`, `file_scores`) |
| List audit runs       | `mj.git.listAuditRuns({ workspace_id: "memory-journal-mcp", project_number: 5, audit_kind: "code-quality", head_sha: headSha, model: "Gemini 4 Neon (Medium)", since: "2026-01-01", limit: 5 })` | Lists recorded audit runs matching `head_sha` (7–40 hex exact/prefix), `model`, and `audited_at >= since` sorted `audited_at DESC, id DESC` (`runs`, `total`) |

### Schema Strictness & Boundary Validation

Verify via `mj_execute_code` (remembering that accessing collection properties such as `.commits`, `.results`, or `.runs` on a failed proxy throws in the sandbox):
- **Strict mode:** Extra unknown keys (e.g. `{ maxCount: 2, bogusKey: 123 }`) reject with `Unrecognized key` across all 9 tools.
- **Numeric & monotonic bounds:** `maxCount` rejects `0`, `-1`, `'abc'`, and `> 10000` (`> 5000` for `getUnreleasedCommits`); `checkEntryStaleness` rejects `entry_id <= 0`, non-integer `entry_id`, `entry_ids: []` / `> 25`, invalid `status_filter`, mutual-exclusion combos (`entry_id` + `entry_ids` or `status_filter`, `entry_ids` + `status_filter`), `limit <= 0`, `limit > 50`, and conflicting `transitions_only`/`transitionsOnly` aliases; `recordAuditRun` rejects `outcome: "converged"` with `pass_count: 1` or non-zero `open_counts` (including `low`), `outcome: "findings_open"` with zero `open_counts`, and foreign/missing `entry_id` (`RESOURCE_NOT_FOUND`), auto-infers `tier: "domain"` for built-in `KNOWN_DOMAIN_AUDIT_SET` slugs (`test-audit`, `dynamic-test`, `fuzz-test`, etc.), and normalizes `open_counts.medium` → `moderate`; `listAuditRuns` rejects `limit: 0` / `501`, invalid `head_sha` (`"not-a-sha"`, `"abc"`), and invalid `since` values (`"2026-02-30"`, `"bad-date"`).
- **String & git safety guards:** `searchCommits` rejects empty or missing `query` (`>= 1` char); `getCommitHistory` / `getReleaseInfo` reject leading-hyphen `ref` values (`--exec=...`, `--help`) and path traversal (`../../etc/passwd`); `recordAuditRun` / `listAuditRuns` reject invalid `model` (control chars, blank/whitespace, `> 128` chars); `recordAuditRun` / `getAuditTrust` reject unresolvable `head_sha` and unsafe `scope_paths`/`paths` (`../etc`, `//server/share`, `file:ads`); unregistered `workspace_id: "test-ws"` rejects on git history/staleness/`recordAuditRun` (and returns `mode: "db_only", git_available: false, head_sha: null` on `getAuditTrust`) instead of falling back to `process.cwd()`.

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- All 9 git tools function correctly via `mj.git.*` inside `mj_execute_code`.
