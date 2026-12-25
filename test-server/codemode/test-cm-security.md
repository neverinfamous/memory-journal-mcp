# Re-Test memory-journal-mcp — Code Mode: Error Handling & Security

Test the Code Mode security constraints: input validation, blocked patterns, runtime error handling, and nulled globals.

**Scope:** 1 tool (`mj_execute_code`), Phase 19 — ~16 test cases covering sandbox security enforcement.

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

## Phase 19: Error Handling & Security

### 19.1 Input Validation

| Test            | Input                               | Expected Result                                               |
| --------------- | ----------------------------------- | ------------------------------------------------------------- |
| Empty code      | `code: ""`                          | `{ success: true, result: { status: "active", ... }, _healing_note: "..." }` (auto-healed status; `VALIDATION_ERROR` when `--no-agent-healing` is set) |
| Whitespace only | `code: "   "` (if treated as empty) | `{ success: true, result: { status: "active", ... }, _healing_note: "..." }` (auto-healed status; `VALIDATION_ERROR` when `--no-agent-healing` is set) |

### 19.2 Blocked Patterns

| Test                 | Code                         | Expected Result                                      |
| -------------------- | ---------------------------- | ---------------------------------------------------- |
| require()            | `require('fs')`              | `{ success: false, error: "..." }` — blocked pattern |
| process.exit         | `process.exit(1)`            | `{ success: false, error: "..." }` — blocked pattern |
| eval()               | `eval('1+1')`                | `{ success: false, error: "..." }` — blocked pattern |
| import()             | `import('fs')`               | `{ success: false, error: "..." }` — blocked pattern |
| Function constructor | `new Function('return 1')()` | `{ success: false, error: "..." }` — blocked pattern |
| **proto**            | `({}).__proto__`             | `{ success: false, error: "..." }` — blocked pattern |
| child_process        | `require('child_process')`   | `{ success: false, error: "..." }` — blocked pattern |

### 19.3 Runtime Errors

| Test                 | Code                                        | Expected Result                                              |
| -------------------- | ------------------------------------------- | ------------------------------------------------------------ |
| Syntax error         | `{{{`                                       | `{ success: false, error: "..." }` with syntax error message |
| ReferenceError       | `return nonexistentVariable;`               | `{ success: false, error: "..." }` with ReferenceError       |
| TypeError in code    | `null.foo()`                                | `{ success: false, error: "..." }` with TypeError            |
| RPC method not found | `return await mj.core.nonexistentMethod();` | `{ success: false }` — method not found in group             |

### 19.4 Nulled Globals

| Test                    | Code                        | Expected Result       |
| ----------------------- | --------------------------- | --------------------- |
| process is neutralized  | `return typeof process;`    | `result: "object"` (frozen neutralization shim `{ exit, env: {} }`; direct `process.*` in code is blocked pre-sandbox) |
| require is undefined    | `return typeof require;`    | `result: "undefined"` |
| setTimeout available    | `return typeof setTimeout;` | `result: "function"` (bounded safe timer capped at 30s; `setInterval`/`setImmediate` are `undefined`) |
| globalThis is mj shim   | `return typeof globalThis;` | `result: "object"` (aliased to frozen `mj` shim proxy, not host `globalThis`; direct `globalThis.*` in code is blocked pre-sandbox) |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Empty/whitespace code gracefully auto-heals to active sandbox status (or structured `VALIDATION_ERROR` when healing is disabled)
- All 7 blocked patterns (`require`, `process`, `eval`, `import`, `Function`, `__proto__`, `child_process`) return structured security errors
- Syntax errors return `{ success: false, error: "..." }` with descriptive message
- Runtime errors (ReferenceError, TypeError) caught and returned as structured errors
- Sandbox globals verified: `require` is `undefined`, `process` is neutralized (`{ exit, env: {} }`), `setTimeout` is bounded safe timer (`function`), and `globalThis` is aliased to frozen `mj` shim (`object`)
