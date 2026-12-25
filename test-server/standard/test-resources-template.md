# Re-Test memory-journal-mcp — Resources

**Scope:** All 22 template MCP resources (happy path + error/boundary paths + telemetry verification). See `test-resources-static.md` for the 39 static resources.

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

## Phase 10: Template Resources (22 templates)

> [!NOTE]
> - `read_resource` is read-only against primary DBs. Never mutate production or team DBs; pass `use_test_db: true` on any live tool call if invoked.
> - Pass `?pin_session=false` when inspecting `memory://briefing/<repo>`, `memory://agent-context/<repo>`, or `memory://agent-id/<repo>` to avoid mutating sticky session state, and do not substitute bare static aliases (`memory://agent-id`, `memory://briefing`, `memory://graph`, `memory://repo-map`) for `/{+repo}` templates.
> - In multi-project `projectRegistry` setups, target `memory-journal-mcp` / project `5` (and baseline milestone `#2`) for happy paths. Note `memory://issues/55/entries` and `memory://prs/67/entries` return `count: 0` cleanly when no primary-DB entries reference `#55`/`#67`, while `memory://prs/67/timeline` returns live merged `prMetadata` once the session is pinned to `memory-journal-mcp` (if pinned to another repo without PR `#67` or unpinned `default`, it degrades cleanly to `prMetadata: null`).
> - `memory://help/{group}` respects active `tool_filter` unless `codemodeInternalFullAccess` is enabled; verify all 11 API groups (`core`..`codemode`), `export` alias, and static topics (`gotchas`, `templates`).

### 1.2 Template Resources — Happy Path

> [!CAUTION]
> Issue and PR template URIs require the `/entries` or `/timeline` suffix — they are **NOT** bare `memory://issues/{number}` or `memory://prs/{number}`. Using bare URIs throws `-32002 ResourceNotFound` (`"Resource not found: ..."`). Always use the full paths shown below.

| Template           | Test URI                                                        | Expected Result                                                                                                                     |
| ------------------ | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Project timeline   | `memory://projects/5/timeline`                                  | `{ projectNumber: 5, entries, count, _meta }` timeline data                                                                         |
| Issue entries      | `memory://issues/55/entries`                                    | `{ issueNumber: 55, entries, count, hint?, _meta }` (`entries: []`, `count: 0` + `hint` when unlinked in primary DB)                |
| PR entries         | `memory://prs/67/entries`                                       | `{ prNumber: 67, entries, count, hint?, _meta }` (`entries: []`, `count: 0` + `hint` when unlinked in primary DB)                   |
| PR timeline        | `memory://prs/67/timeline`                                      | PR lifecycle with fenced `prMetadata` (live merged state for `#67`), `entries`, and `timelineNote`                                  |
| Kanban JSON        | `memory://kanban/5`                                             | Board JSON (`projectId`, `projectNumber: 5`, `statusOptions`, `columns`, `totalItems`)                                              |
| Kanban by repo     | `memory://kanban/memory-journal-mcp/5`                          | Kanban board JSON scoped explicitly to `memory-journal-mcp`                                                                         |
| Milestone detail   | `memory://milestones/2`                                         | After pinning (or matching default repo): Milestone `#2` with `completionPercentage`, `openIssues` + `closedIssues`, and `hint`; when unpinned on `default` in multi-workspace mode, returns `GitHub integration not available` |
| Milestone by repo  | `memory://milestones/memory-journal-mcp/2`                      | Milestone `#2` detail scoped explicitly to `memory-journal-mcp`                                                                     |
| Briefing by repo   | `memory://briefing/memory-journal-mcp?pin_session=false`        | Repo-scoped Markdown context table (`Workspace: **memory-journal-mcp**`, `<untrusted_remote_content_<32-hex>>` fences, conditional `Decision conflicts:` 0 tokens when empty) + directive footer |
| Agent Context      | `memory://agent-context/memory-journal-mcp?pin_session=false`   | `text/yaml` context (`Project: memory-journal-mcp`, `Project Number: 5`, `Workspace ID: memory-journal-mcp`, `Instructions`)        |
| Agent ID by repo   | `memory://agent-id/memory-journal-mcp?pin_session=false`        | Repo-scoped agent context alias (`text/yaml`, matching `agent-context/{+repo}`)                                                     |
| Actions by repo    | `memory://actions/recent/memory-journal-mcp`                    | Recent workflow runs scoped to `memory-journal-mcp` (`source: "github_api"`, `entries`, `count`)                                    |
| Milestones by repo | `memory://github/milestones/memory-journal-mcp`                 | Open milestones scoped to `memory-journal-mcp` with `completionPercentage`                                                          |
| Status by repo     | `memory://github/status/memory-journal-mcp`                     | Compact GitHub status JSON (`repository`, `branch`, `commit`, `ci`, `issues`, `pullRequests`, `kanbanSummary`, `milestones`)        |
| Commits            | `memory://commits/5`                                            | `{ projectNumber: 5, commits, metadata, enrichedCommits, count, _meta }` (unique canonical `enrichedCommits` hashes)                |
| Commits by Issue   | `memory://commits/5/by-issue`                                   | `{ projectNumber: 5, issues, _meta }` grouped by referenced GitHub issue                                                            |
| Commits by PR      | `memory://commits/5/by-pr`                                      | `{ projectNumber: 5, pullRequests, _meta }` grouped by referenced GitHub PR                                                         |
| Staleness project  | `memory://staleness/5`                                          | `{ project_number: 5, status, last_5_entries, tag_breakdown, type_breakdown, weekly_trend, _meta }`                                 |
| Graph by repo      | `memory://graph/memory-journal-mcp`                             | Repo-scoped 14-day Markdown relationship neighborhood (`edges (prioritized, newest first)`), degrees (`↔N`), and unlinked IDs                                       |
| Repo map by repo   | `memory://repo-map/memory-journal-mcp` & `memory://repo-map/memory-journal-mcp?path=src&depth=2&max_entries=50&include_git=false&include_anchors=false` | Repo-scoped Markdown directory tree, live file counts, cached git recency, code-map summary, and filtered query options (`omit pin_session`) |
| Help group detail  | `memory://help/<group>`                                         | Test all 11 API groups (`core`..`codemode`, JSON, including `relationships` 3 tools w/ `unlink_entries` and `team` 40 tools w/ `team_unlink_entries`), `export` alias (`io`), and static topics (`gotchas`, `templates`, `text/markdown`) |
| Help audit profile | `memory://help/audit/typescript`                                | Read-only language audit gate profile (`typescript`, `python`, `powershell`, `go`, `rust`) in `text/markdown`                         |

### 1.3 Template Resources — Error & Boundary Paths

| Check                          | Test URI(s)                                                                                                  | Expected Result                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Unresolved project number      | `memory://projects/99999/timeline`, `memory://kanban/99999`, `memory://commits/99999`, `memory://staleness/99999` | `{ status: "unresolved", error, hint }` (and empty `entries`/`commits` where applicable; no crash)                              |
| Nonexistent issue/PR entries   | `memory://issues/999999/entries`, `memory://prs/999999/entries`, `memory://prs/999999/timeline`              | Empty `entries: []`, `count: 0`, `prMetadata: null` with graceful `timelineNote`/`hint` (no crash)                               |
| Nonexistent milestone          | `memory://milestones/999999`, `memory://milestones/memory-journal-mcp/999999`                                | Scoped `memory://milestones/<repo>/999999` (or `999999` once pinned) throws `-32002 ResourceNotFound` (`"Milestone #999999 not found"`); unpinned `default` multi-workspace returns structured `error` |
| Bare issue/PR URIs (unmatched) | `memory://issues/55`, `memory://prs/67`                                                                      | Throws `-32002 ResourceNotFound` (`"Resource not found: ..."`)                                                                   |
| Invalid numeric IDs            | `abc`, `0`, `-1` on `projects/{n}/timeline`, `issues/{n}/entries`, `prs/{n}/*`, `kanban/*/{n}`, `milestones/*/{n}`, `commits/{n}*`, `staleness/{n}` | Throws `-32602 InvalidParams` (`"Invalid ... number"` / `"Project number must be a valid integer"`)                              |
| Unknown help group             | `memory://help/nonexistentgroup`, `memory://help/audit/invalidlang`                                          | Throws `-32602 InvalidParams` (`Group "nonexistentgroup" not found...` / unsupported audit language)                              |
| Help query param rejection     | `memory://help/core?foo=bar`, `memory://help/audit/typescript?foo=bar`                                       | Fails closed with `-32602 InvalidParams` (`assertNoHelpQueryParams`)                                                             |
| Unregistered repo (graceful)   | `briefing/nonexistent-repo`, `graph/nonexistent-repo`, `repo-map/nonexistent-repo-xyz`, `agent-context/nonexistent-repo`, `agent-id/nonexistent-repo` | Graceful `unresolved` Markdown/YAML guidance (no crash; no host filesystem probing)                                              |
| Unregistered repo (GitHub)     | `github/status/nonexistent-repo`, `github/milestones/nonexistent-repo`, `milestones/nonexistent-repo/2`; `actions/recent/nonexistent-repo` | `status`/`milestones` return `{ error: "Repository not found in registry: ..." }`; `actions/recent/...` throws `-32602 InvalidParams` |
| Owner mismatch & bad slugs     | `github/{status,milestones}/bad/repo/extra`, `github/status/%2E%2E%2F%2E%2E`, `github/status/..%2F..`, `{github/status,github/milestones,milestones,kanban}/wrongowner/memory-journal-mcp*`, `kanban/memory-journal-mcp/999` | Throws `-32602 InvalidParams` (`Invalid repository name format`, `Repository owner mismatch`, or project scope mismatch); unencoded `github/status/..` and `github/status/%2E` collapse under WHATWG `new URL()` dot-segment normalization before template matching (`-32002 ResourceNotFound` over MCP wire; `-32602` in direct `readResource()`) |
| Wildcards, traversal & queries | `briefing/*`, `graph/*`, `repo-map/*`, `agent-context/*`, `agent-id/*`, `repo-map/memory-journal-mcp?path=../../etc`, `repo-map/memory-journal-mcp?depth=abc`, `repo-map/memory-journal-mcp?pin_session=false` | Throws `-32602 InvalidParams` (stateless `repo-map` emits `omit pin_session` hint; URL-encoded `repo-map/bad%2F..%2F..%2Fetc` resolves safely as unresolved without filesystem access) |
| Oversized URI (> 8192 B)       | `memory://briefing/memory-journal-mcp?q=<8193+ UTF-8 bytes>`                                                 | Throws `-32602 InvalidParams` (`Resource URI exceeds maximum allowed length (8192 bytes)`) — verified via Vitest (`registration.test.ts`, `audit-pass50-security-regression.test.ts`) |
| Error telemetry verification   | Read `memory://metrics/resources` & `memory://metrics/summary` after testing                                 | Records both matched and unmatched template read errors cleanly (`read_count`, `error_count`) without double-counting or crashes |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- All 22 template MCP resources return expected `mimeType`, valid schemas, and expected data for project `5`, `memory-journal-mcp`, and milestone `#2`.
- `memory://help/{group}` covers all 11 API groups (`core`, `search`, `analytics`, `relationships`, `io`, `admin`, `github`, `git`, `backup`, `team`, `codemode`), the `export` alias, and static topics (`gotchas`, `templates`, `text/markdown`).
- All template error and boundary paths (unresolved projects/repos, `-32002` on missing milestones, bare `issues/{n}`/`prs/{n}`, and WHATWG-normalized `..`/`%2E` segments, `-32602` on `abc`/`0`/`-1` IDs, unknown help group, owner mismatches, malformed & slash-encoded dot-segment slugs `%2E%2E%2F%2E%2E`/`..%2F..`, wildcard `*`, path traversal/invalid query params, and `> 8192`-byte URI cap via Vitest) fail cleanly without crashes.
- `memory://metrics/resources` and `memory://metrics/summary` accurately record both matched and unmatched template errors without double-counting or unescaped URI output.