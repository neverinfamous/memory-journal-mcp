# Re-Test memory-journal-mcp — Payload Optimization

**Scope:** Body and comment truncation (`truncate_body`, `include_comments`), truncation metadata (`bodyTruncated`, `bodyFullLength`, `comments`, `commentCount`), and strict validation/scope boundaries for `get_github_issue` and `get_github_pr` (using `use_test_db: true`).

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

## 16.2 Body Truncation (`get_github_issue`, `get_github_pr`)

> [!NOTE]
> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_github_issues`, `get_github_prs`, `get_github_issue`, `get_github_pr`) so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` (or `repo: "neverinfamous/memory-journal-mcp"` / `project_number: 5`) when running outside repo CWD under multi-workspace `projectRegistry`.
> - `get_github_issue` accepts `truncate_body` (integer `0–100000`, numeric integer strings coerced, default `800`, `0` = full body) and `include_comments` (boolean, default `false`). `get_github_pr` accepts `truncate_body` (`0–100000`, default `800`).
> - When `truncate_body > 0` and the raw body exceeds `truncate_body` chars, the handler slices the raw body to `truncate_body` chars, appends `\n\n[Truncated... remaining <N> chars]`, and wraps it in per-response `<untrusted_remote_content_<32-hex>>` tags (so the returned `body` string length includes the truncation suffix and fence tags, while the preserved content excerpt is `<= truncate_body` chars). `issue.bodyTruncated` / `pullRequest.bodyTruncated` is `true` and `issue.bodyFullLength` / `pullRequest.bodyFullLength` reports the pre-truncation character length.
> - When `truncate_body: 0` or the raw body is `<= truncate_body` chars (or `null`/empty), `bodyTruncated` is `false` and `bodyFullLength` is omitted (`undefined`).
> - When `include_comments: true`, `get_github_issue` returns top-level `comments` (`[{ author, body, createdAt }]`, with each comment `body` also bounded by `truncate_body` and fenced) and top-level `commentCount` (`comments.length`), while `issue.commentsCount` reflects GitHub's comment count regardless of `include_comments`. When `include_comments` is `false`/omitted, top-level `comments` and `commentCount` are absent (`undefined`).
> - Client / `PreToolUse` pre-validation may reject non-boolean `include_comments: "true"` or raw `{}` before transport; verify raw MCP `{}` and type-mismatch boundaries via `tests/handlers/github-body-truncation.test.ts`, `tests/handlers/github-tool-handlers.test.ts`, `tests/handlers/tool-output-schemas.test.ts`, `tests/e2e/payloads-body-truncation.spec.ts`, `tests/e2e/payloads-github.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, and `tests/e2e/stdio-transport.spec.ts`.

| #   | Test                          | Command                                                                                                                        | Expected Result                                                                                                                                      |
| --- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 7   | Default truncation            | `get_github_issue(issue_number: <long_issue>, workspace_id: "memory-journal-mcp", use_test_db: true)`                          | Raw excerpt `<= 800` chars + truncation suffix inside `<untrusted_remote_content_<32-hex>>`, `issue.bodyTruncated: true`, `issue.bodyFullLength` matches original length (`false` with `bodyFullLength` omitted on short bodies `<= 800`) |
| 8   | Full body                     | `get_github_issue(issue_number: <long_issue>, truncate_body: 0, workspace_id: "memory-journal-mcp", use_test_db: true)`        | Full body returned inside `<untrusted_remote_content_<32-hex>>`, `issue.bodyTruncated: false`, `issue.bodyFullLength` omitted (`undefined`)                   |
| 9   | Custom truncation             | `get_github_issue(issue_number: <long_issue>, truncate_body: 100, workspace_id: "memory-journal-mcp", use_test_db: true)`      | Raw excerpt `<= 100` chars + `[Truncated... remaining <N> chars]` inside `<untrusted_remote_content_<32-hex>>`, `issue.bodyTruncated: true`, `issue.bodyFullLength` shows original length |
| 10  | Include comments              | `get_github_issue(issue_number: <issue_with_comments>, include_comments: true, workspace_id: "memory-journal-mcp", use_test_db: true)` | Top-level `comments` array present (each comment `body` fenced and bounded by `truncate_body`), `commentCount` matches `comments.length`             |
| 11  | Default no comments           | `get_github_issue(issue_number: <issue_with_comments>, workspace_id: "memory-journal-mcp", use_test_db: true)`                 | Top-level `comments` and `commentCount` absent (`undefined`), while `issue.commentsCount` reflects GitHub comment count                              |
| 12  | PR default & custom truncation | `get_github_pr(pr_number: <long_pr>, workspace_id: "memory-journal-mcp", use_test_db: true)` (also `truncate_body: 100` & short PR) | `pullRequest.bodyTruncated: true` and `pullRequest.bodyFullLength` present when original exceeds `truncate_body` (`false` with `bodyFullLength` omitted on short PRs) |
| 13  | PR full body                  | `get_github_pr(pr_number: <long_pr>, truncate_body: 0, workspace_id: "memory-journal-mcp", use_test_db: true)`                 | Full PR body returned inside `<untrusted_remote_content_<32-hex>>`, `pullRequest.bodyTruncated: false`, `pullRequest.bodyFullLength` omitted (`undefined`)     |

### 16.2.1 Strict Schema & Boundary Validation

| Test                      | Command/Action                                                                                                                                    | Expected Result                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Bounds & integer coercion | `truncate_body: 100000` and `"100"` accepted; `truncate_body: -1`, `100001`, `1.5`, `"abc"` on `get_github_issue` & `get_github_pr`                | Max `100000` and `"100"` succeed; out-of-range, non-integer, and non-numeric values return structured `VALIDATION_ERROR` without raw `-32602` leakage |
| Types, aliases & strict   | `include_comments: "true"`, `{}` empty params, solo `issue_id`/`pr_id` vs conflicting `issue_number`+`issue_id` / `pr_number`+`pr_id`, `unknown_key_xyz: 123` | Solo aliases promote cleanly; invalid types, missing required IDs, conflicting aliases, and unknown `.strict()` keys return structured `VALIDATION_ERROR` without `-32602` leakage |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Default `truncate_body: 800` slices raw bodies (and comments when `include_comments: true`) > 800 chars, sets `bodyTruncated: true` and `bodyFullLength` on `issue` / `pullRequest`, and returns `bodyTruncated: false` without `bodyFullLength` when original body `<= truncate_body`.
- `truncate_body: 0` disables truncation (full body returned inside `<untrusted_remote_content_<32-hex>>`, `bodyTruncated: false`, `bodyFullLength` omitted), and custom `truncate_body` (e.g., `100`, coerced `"100"`, and max `100000`) bounds both bodies and fetched comments cleanly.
- `include_comments: true` returns top-level `comments` and `commentCount` (`comments.length`), while omitting `include_comments` or setting `false` omits top-level `comments` and `commentCount` while preserving `issue.commentsCount`.
- Bounds (`-1`, `100001`, `1.5`, `"abc"`), type mismatches (`include_comments: "true"`), missing required IDs (`{}`), conflicting aliases (`issue_number`+`issue_id`, `pr_number`+`pr_id`), and `.strict()` unknown keys return structured `VALIDATION_ERROR` with zero raw `-32602` leakage.