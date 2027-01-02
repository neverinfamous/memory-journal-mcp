export function applyStandardFixesRelationships(file, fixedContent) {
  if (file === 'test-core-relationships.md') {
    const relBody = [
      '## Phase 5: Relationships & Visualization',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`link_entries`, `unlink_entries`, `visualize_relationships`) alongside `workspace_id: "test-ws"`, `project_number: 999` so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` seed entries stay intact (e.g., `<A>`=S1, `<B>`=S2, `<C>`=S3, `<D>`=S4, `<E>`=S5, `<F>`=S6, `<G>`=S7).',
      '> - **Client / `PreToolUse` Pre-Validation & Graph Resource**: Where Antigravity `PreToolUse` or client schema validation blocks omitted/blank/`"*"` `workspace_id` or type mismatches before transport, verify via `tests/handlers/relationship-validation.test.ts`, `tests/handlers/relationship-unlink-and-team-viz.test.ts`, `tests/database/migration-035-relationships.test.ts`, `tests/unit/relationship-graph-briefing-optimizations.test.ts`, `tests/unit/graph-briefing-pivots.test.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, and `tests/e2e/boundary.spec.ts`. Note `read_resource("memory://graph")` reads the active production workspace (`memory://graph/<repo>`), while `tests/unit/graph-briefing-pivots.test.ts` and `tests/unit/relationship-graph-briefing-optimizations.test.ts` cover `memory://graph/test-ws` prioritized Tier 0/1/2 edges and multi-workspace starvation immunity.',
      '',
      '### 4.1 Basic Relationships (`link_entries`, `unlink_entries`, `visualize_relationships`)',
      '',
      '| Test                    | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Link entries            | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "references")`                                | Relationship created (`success: true`, `relationship`)                                                                                      |',
      '| Duplicate link          | Call `link_entries` again with same params                                                                                                                         | Atomic `INSERT OR IGNORE` returns `success: true`, `duplicate: true`, `message: "Relationship already exists"`, existing `relationship`     |',
      '| Unified 9-alias parity  | `link_entries` / `unlink_entries` with legacy synonyms (`relates_to`, `related_to`, `duplicates` → `references`; `depends_on` → `blocked_by`; `builds_on`, `continues`, `evolves`, `supersedes` → `evolves_from`; `resolves` → `resolved`) | Canonicalizes identically across `link_entries`, `unlink_entries`, `create_entry`, `team_*`, and CLI                                        |',
      '| Unlink specific type    | `unlink_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "references")`                              | Removes matching edge (`success: true`, `deleted: true`, `deleted_count: 1`), then re-link if needed for downstream traversal checks        |',
      '| Unlink idempotent 0-hit | Repeat `unlink_entries` on absent edge                                                                                                                             | Returns `success: true`, `deleted: false`, `deleted_count: 0`, `message: "No matching relationship found"`                                  |',
      '| Unlink all directed     | Create 2 types `<F> -> <G>` (`references`, `clarifies`) plus reverse `<G> -> <F>`, then `unlink_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <F>, to_entry_id: <G>)` (omit `relationship_type`) | Removes both `<F> -> <G>` edges (`deleted_count: 2`) while preserving reverse `<G> -> <F>` (clean up `<G> -> <F>` afterward)                |',
      '| Nonexistent endpoints   | `link_entries` & `unlink_entries` with `from_entry_id: 999999` or `to_entry_id: 999999` (`workspace_id: "test-ws", project_number: 999`)                           | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Visualize               | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                                             | JSON object with `mermaid` string field containing diagram, `entry_count`, `relationship_count`, `nodes`, `edges`                           |',
      '| Link with description   | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <C>, relationship_type: "implements", description: "Implements the plan")` | Relationship created with `description: "Implements the plan"`                                                                              |',
      '| Reverse duplicate       | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <B>, to_entry_id: <A>, relationship_type: "references")`                                | Succeeds — only same-direction `(from_entry_id, to_entry_id, relationship_type)` duplicates are deduplicated                                |',
      '| Visualize nonexistent   | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                                                                          | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Visualize by tags       | `visualize_relationships(workspace_id: "test-ws", project_number: 999, tags: ["release"])` (with `<C> -> <D>` linked; both carry `"release"` in `test-seed.md`, plus `entry_id` + `tags` across untagged 1-hop bridge) | Single-visit BFS reaches 2-hop tagged targets across untagged 1-hop bridges and scopes diagram to `"release"` entries                       |',
      '| Visualize depth 3       | Link `<C> -> <D> -> <E>` (3 hops from `<A>`), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3)`                | Deeper traversal than default `depth: 2` (reaches `<E>` at hop 3)                                                                           |',
      '| Visualize custom limit  | Link `<D> -> <F>`, `<D> -> <G>` (> 5 connected nodes), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3, limit: 5)` | Diagram limited to `5` entries (`entry_count: 5`)                                                                                           |',
      '| Graph resource          | Read `memory://graph`                                                                                                                                              | Compact Markdown (`text/markdown` MIME) with `edges (prioritized, newest first)` header (Tier 0 causal > Tier 1 non-narrative > Tier 2 narrative), degrees (`↔N`), and unlinked entry IDs |',
      '| Cross-workspace links   | `link_entries` & `unlink_entries` with `target_workspace_id` / `target_project_number` (disposable target entry) and `visualize_relationships(workspace_id: "*", cross_workspace_only: true)` | Creates/removes cross-workspace personal edges cleanly; `cross_workspace_only: true` returns only cross-workspace edges when `workspace_id: "*"` |',
      '',
      '### 4.2 Causal Relationship Types',
      '',
      '| Test               | Command/Action                                                                                                                        | Expected Result                                                                                  |',
      '| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |',
      '| blocked_by type    | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "blocked_by")`   | Relationship created with `blocked_by` type (`depends_on` alias also maps to `blocked_by`)       |',
      '| resolved type      | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "resolved")`     | Relationship created with `resolved` type (`resolves` alias also maps to `resolved`)             |',
      '| caused type        | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "caused")`       | Relationship created with `caused` type                                                          |',
      '| Causal viz arrows  | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                | Mermaid shows `--x` (`blocked_by`), `==>` (`resolved`), `-.->` (`caused`) arrows                 |',
      '| Graph neighborhood | Read `memory://graph` (plus `memory://graph/test-ws` in `tests/unit/relationship-graph-briefing-optimizations.test.ts`)               | Markdown (`text/markdown`): `edges (prioritized, newest first)` with `- #from -<type>-> #to`     |',
      '',
      '### 4.3 Strict Schema & Boundary Validation',
      '',
      '| Test                            | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Empty / type mismatch / loop    | `link_entries({})`, `unlink_entries({})`, `from_entry_id: "abc"`, `entry_id: "abc"`, self-loop (`from_entry_id === to_entry_id`), invalid `relationship_type`/`format`/`source` | Structured `VALIDATION_ERROR` (never raw `-32602`)                                                                                          |',
      '| Bounds, clamp & alias conflicts | `depth: 0` / `4`, `limit: 0`, `limit: 600` (auto-clamps to `500`), > 2000-char `description`, > 100-char tag, conflicting `from_entry_id`/`from` or `tags`/`q`     | `limit: 600` clamps to `500`; invalid bounds, lengths, and conflicting aliases fail closed with `VALIDATION_ERROR`                          |',
      '| Strict keys, workspace & tags   | `unknown_key_xyz: 123`, `workspace_id: ""` / `"   "`, `link_entries(..., workspace_id: "*")`, `unlink_entries(..., workspace_id: "*")`, `visualize_relationships(tags: [] / ["   "] / q: "   ")` | Fails closed with `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `.strict()`) instead of silent fallback             |',
      '| Cross-workspace boundary guards | `target_workspace_id: "*"` / `""`, `target_project_number` without `target_workspace_id` (`link_entries`/`unlink_entries`), and `visualize_relationships(workspace_id: "test-ws", cross_workspace_only: true)` | Fails closed with `VALIDATION_ERROR` (wildcard/blank target workspace, orphaned target project number, or non-wildcard `cross_workspace_only`) |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Causal relationship types (`blocked_by`, `resolved`, `caused`) and all 9 legacy synonyms normalize and create/unlink cleanly',
      '- `unlink_entries` deletes a specific `relationship_type` or all directed edges when omitted, returns `{ deleted: false, deleted_count: 0 }` idempotently when absent, and preserves reverse edges',
      '- `link_entries`, `unlink_entries`, and `visualize_relationships` return `success: false` (`RESOURCE_NOT_FOUND`) for nonexistent or out-of-scope entry IDs',
      '- `visualize_relationships` uses single-visit BFS (reaching multi-hop `tags` across untagged bridge nodes), shows distinct arrows for causal types, and supports `tags`, `depth`, `limit`, `include_content`, and `format` filters',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictTagNameSchema`, numeric bounds (`limit: 600` auto-clamp to `500`), and alias conflict guards reject invalid inputs with `VALIDATION_ERROR` without `-32602` leakage',
      '- `memory://graph` returns the compact Markdown neighborhood (`edges (prioritized, newest first)`) prioritizing Tier 0 causal and Tier 1 non-narrative edges ahead of Tier 2 commit narratives without sibling-workspace starvation',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 5: Relationships & Visualization[\s\S]*$/, relBody);
  }
  if (file === 'test-tool-group-relationships-part1.md') {
    fixedContent = fixedContent
      .replace(
        '| `link_entries`            | Link valid entries (`workspace_id: "test-ws", project_number: 999`) | `from_entry_id: 999999` (`RESOURCE_NOT_FOUND`), self-loop, `workspace_id: "*"` (`VALIDATION_ERROR`)          | ⚠️ Should return validation error | `from_entry_id: "abc"`        |',
        '| `link_entries`            | Link valid entries (`workspace_id: "test-ws", project_number: 999`) and cross-workspace `target_workspace_id` / `target_project_number` | `from_entry_id: 999999` (`RESOURCE_NOT_FOUND`), self-loop, `workspace_id: "*"`, `target_workspace_id: "*"` / `""`, `target_project_number` without `target_workspace_id` (`VALIDATION_ERROR`) | ⚠️ Should return validation error | `from_entry_id: "abc"`        |'
      )
      .replace(
        '| `unlink_entries`          | Unlink specific type & all directed edges (`deleted`, `deleted_count`) | `from_entry_id: 999999` (`RESOURCE_NOT_FOUND`), self-loop, `workspace_id: "*"` (`VALIDATION_ERROR`)          | ⚠️ Should return validation error | `from_entry_id: "abc"`        |',
        '| `unlink_entries`          | Unlink specific type, cross-workspace `target_workspace_id` / `target_project_number`, & all directed edges (`deleted`, `deleted_count`) | `from_entry_id: 999999` (`RESOURCE_NOT_FOUND`), self-loop, `workspace_id: "*"`, `target_workspace_id: "*"` / `""`, `target_project_number` without `target_workspace_id` (`VALIDATION_ERROR`) | ⚠️ Should return validation error | `from_entry_id: "abc"`        |'
      );
    if (!fixedContent.includes('Cross-Workspace Targets')) {
      fixedContent = fixedContent.replace(
        '- **Idempotent Unlinks**:',
        '- **Cross-Workspace Targets**: Verify `target_workspace_id` and `target_project_number` work for valid personal cross-workspace edges and reject `"*"`, blank strings, and `target_project_number` without `target_workspace_id` (`VALIDATION_ERROR`).\n- **Idempotent Unlinks**:'
      );
    }
  }
  if (file === 'test-tool-group-relationships-part2.md') {
    fixedContent = fixedContent.replace(
      '| `visualize_relationships` | Visualize entry #1 | `entry_id: 999999` (nonexistent entry)                                  | Should succeed / empty graph      | `entry_id: "abc"`             |',
      '| `visualize_relationships` | Visualize entry #1 & `workspace_id: "*", cross_workspace_only: true` | `entry_id: 999999` (nonexistent entry), `cross_workspace_only: true` with concrete `workspace_id` (`VALIDATION_ERROR`) | Should succeed / empty graph      | `entry_id: "abc"`             |'
    );
    if (!fixedContent.includes('Cross-Workspace Filtering')) {
      fixedContent = fixedContent.replace(
        '- **Visualize Tags**:',
        '- **Cross-Workspace Filtering**: Verify `cross_workspace_only: true` succeeds with `workspace_id: "*"` and rejects concrete `workspace_id` values (`VALIDATION_ERROR`).\n- **Visualize Tags**:'
      );
    }
  }
  if (file === 'test-team-relationships.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team relationships (`team_link_entries`, `team_unlink_entries`, `team_visualize_relationships`) in Phase 14.11, including wildcard project-scoped visualization and strict schema validation.'
    );
    if (!fixedContent.includes('| Visualize wildcard')) {
      fixedContent = fixedContent.replace(
        '| Visualize nonexistent | `team_visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                                    | Structured `RESOURCE_NOT_FOUND` error                |',
        [
          '| Visualize nonexistent | `team_visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                                    | Structured `RESOURCE_NOT_FOUND` error                |',
          '| Visualize wildcard    | `team_visualize_relationships(workspace_id: "*", project_number: 999, entry_id: <A>)` & omitted `entry_id`                        | Succeeds scoped to `project_number: 999` (root-entry BFS stays pinned to root entry\'s workspace) |',
          '| Wildcard missing proj | `team_visualize_relationships(workspace_id: "*")` (without `project_number`)                                                      | Structured `VALIDATION_ERROR`                        |',
        ].join('\n')
      );
    }
  }
  return fixedContent;
}
