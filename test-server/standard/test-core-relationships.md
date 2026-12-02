# Re-Test memory-journal-mcp — Relationships & Visualization

**Scope:** Entry linking, causal relationship types, visualization (Mermaid), and graph resources.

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

## Phase 5: Relationships & Visualization

> [!NOTE]
> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`link_entries`, `visualize_relationships`) alongside `workspace_id: "test-ws"`, `project_number: 999` so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` seed entries stay intact (e.g., `<A>`=S1, `<B>`=S2, `<C>`=S3, `<D>`=S4, `<E>`=S5, `<F>`=S6, `<G>`=S7).
> - **Client / `PreToolUse` Pre-Validation & Graph Resource**: Where Antigravity `PreToolUse` or client schema validation blocks omitted/blank/`"*"` `workspace_id` or type mismatches before transport, verify via `tests/handlers/relationship-validation.test.ts`, `tests/handlers/tool-handler-coverage.test.ts`, `tests/unit/graph-briefing-pivots.test.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, and `tests/e2e/boundary.spec.ts`. Note `read_resource("memory://graph")` reads the active production workspace (`memory://graph/<repo>`), while `tests/unit/graph-briefing-pivots.test.ts` covers `memory://graph/test-ws` with causal edges.

### 4.1 Basic Relationships

| Test                    | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Link entries            | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "references")`                                | Relationship created (`success: true`, `relationship`)                                                                                      |
| Duplicate link          | Call `link_entries` again with same params                                                                                                                         | Returns `success: true`, `duplicate: true`, `message: "Relationship already exists"`, existing `relationship`                               |
| Link nonexistent source | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: 999999, to_entry_id: <B>, relationship_type: "references")`                             | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |
| Link nonexistent target | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: 999999, relationship_type: "references")`                             | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |
| Visualize               | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                                             | JSON object with `mermaid` string field containing diagram, `entry_count`, `relationship_count`, `nodes`, `edges`                           |
| Link with description   | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <C>, relationship_type: "implements", description: "Implements the plan")` | Relationship created with `description: "Implements the plan"`                                                                              |
| Reverse duplicate       | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <B>, to_entry_id: <A>, relationship_type: "references")`                                | Succeeds — only same-direction duplicates are checked                                                                                       |
| Visualize nonexistent   | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                                                                          | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |
| Visualize by tags       | `visualize_relationships(workspace_id: "test-ws", project_number: 999, tags: ["release"])` (with `<C> -> <D>` linked; both carry `"release"` in `test-seed.md`)   | Diagram scoped to entries with `"release"` tag (`edges` includes `<C> -> <D>`)                                                              |
| Visualize depth 3       | Link `<C> -> <D> -> <E>` (3 hops from `<A>`), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3)`                | Deeper traversal than default `depth: 2` (reaches `<E>` at hop 3)                                                                           |
| Visualize custom limit  | Link `<D> -> <F>`, `<D> -> <G>` (> 5 connected nodes), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3, limit: 5)` | Diagram limited to `5` entries (`entry_count: 5`)                                                                                           |
| Graph resource          | Read `memory://graph`                                                                                                                                              | Compact Markdown (`text/markdown` MIME) neighborhood edge list, degrees (`↔N`), and unlinked entry IDs                                      |

### 4.2 Causal Relationship Types

| Test               | Command/Action                                                                                                                        | Expected Result                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| blocked_by type    | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "blocked_by")`   | Relationship created with `blocked_by` type                                                      |
| resolved type      | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "resolved")`     | Relationship created with `resolved` type                                                        |
| caused type        | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "caused")`       | Relationship created with `caused` type                                                          |
| Causal viz arrows  | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                | Mermaid shows `--x` (`blocked_by`), `==>` (`resolved`), `-.->` (`caused`) arrows                 |
| Graph neighborhood | Read `memory://graph` (plus `memory://graph/test-ws` in `tests/unit/graph-briefing-pivots.test.ts`)                                  | Markdown (`text/markdown`): `- #from -<type>-> #to` edges including causal types                 |

### 4.3 Strict Schema & Boundary Validation

| Test                            | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty / type mismatch / loop    | `link_entries({})`, `from_entry_id: "abc"`, `entry_id: "abc"`, self-loop (`from_entry_id === to_entry_id`), invalid `relationship_type`/`format`/`source`          | Structured `VALIDATION_ERROR` (never raw `-32602`)                                                                                          |
| Bounds, clamp & alias conflicts | `depth: 0` / `4`, `limit: 0`, `limit: 600` (auto-clamps to `500`), > 2000-char `description`, > 100-char tag, conflicting `from_entry_id`/`from` or `tags`/`q`     | `limit: 600` clamps to `500`; invalid bounds, lengths, and conflicting aliases fail closed with `VALIDATION_ERROR`                          |
| Strict keys, workspace & tags   | `unknown_key_xyz: 123`, `workspace_id: ""` / `"   "`, `link_entries(..., workspace_id: "*")`, `visualize_relationships(tags: [] / ["   "] / q: "   ")`              | Fails closed with `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `.strict()`) instead of silent fallback             |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Agent reports the Total Token Estimate in the final summary (using `_meta.tokenEstimate` from responses). The tokens tracked should only count the estimated tokens that actually entered the context window.
- Causal relationship types (`blocked_by`, `resolved`, `caused`) create correctly
- `link_entries` and `visualize_relationships` return `success: false` (`RESOURCE_NOT_FOUND`) for nonexistent entry IDs
- `visualize_relationships` shows distinct arrows for causal types and supports `tags`, `depth`, and `limit` filters
- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictTagNameSchema`, numeric bounds (`limit: 600` auto-clamp to `500`), and alias conflict guards reject invalid inputs with `VALIDATION_ERROR` without `-32602` leakage
- `memory://graph` returns the compact Markdown neighborhood edge list (`text/markdown`) covering recent edges and causal relationship types