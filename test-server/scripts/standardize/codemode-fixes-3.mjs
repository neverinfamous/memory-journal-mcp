/**
 * Codemode standardization fixes (part 3) — dynamic-audit parity additions:
 * - check_entry_staleness: transitions_only, summary, alias-conflict check
 * - get_consolidation_plan: anchorBacklog assertions
 * - update_project: empty audit_matchers: {} VALIDATION_ERROR check
 */
export function applyCodemodeFixes3(file, fixedContent) {
  if (file === 'test-git.md') {
    if (!fixedContent.includes('transitions_only: true')) {
      fixedContent = fixedContent.replace(
        'mj.git.checkEntryStaleness({ entry_id, include_downstream_impact: true })',
        'mj.git.checkEntryStaleness({ entry_id, include_downstream_impact: true, transitions_only: true })'
      );
      fixedContent = fixedContent.replace(
        'Evaluates anchor statuses (`valid` / `stale` / `invalidated`, surfacing 1-hop `impacted_entries` when `include_downstream_impact: true`)',
        'Evaluates anchor statuses (`valid` / `stale` / `invalidated`, returning `summary` `{ checked, changed, invalidated, errors, unchangedOmitted }` and omitting unchanged rows when `transitions_only: true`, plus surfacing 1-hop `impacted_entries` when `include_downstream_impact: true`)'
      );
    }
    if (!fixedContent.includes('transitionsOnly')) {
      fixedContent = fixedContent.replace(
        'and `limit > 50`;',
        '`limit > 50`, and conflicting `transitions_only`/`transitionsOnly` aliases;'
      );
    }
  }
  if (file === 'test-cm-admin-core.md') {
    if (!fixedContent.includes('anchorBacklog')) {
      fixedContent = fixedContent.replace(
        'planWsSuccess: planWs.success === true && planWs.workspaceId === "test-ws",',
        'planWsSuccess: planWs.success === true && planWs.workspaceId === "test-ws" && typeof planWs.anchorBacklog?.totalPending === "number" && typeof planWs.anchorBacklog?.totalStale === "number" && typeof planWs.anchorBacklog?.byWorkspace === "object",'
      );
      fixedContent = fixedContent.replace(
        'planAllSuccess: planAll.success === true && planAll.workspaceId === "*",',
        'planAllSuccess: planAll.success === true && planAll.workspaceId === "*" && typeof planAll.anchorBacklog?.totalPending === "number" && typeof planAll.anchorBacklog?.totalStale === "number" && typeof planAll.anchorBacklog?.byWorkspace === "object",'
      );
    }
  }
  if (file === 'test-cm-admin-projects.md') {
    if (!fixedContent.includes('emptyMatcherRejected')) {
      fixedContent = fixedContent.replace(
        'let invalidMatcher = null\nif (pNum) {',
        'let invalidMatcher = null\nlet emptyMatcher = null\nif (pNum) {'
      );
      fixedContent = fixedContent.replace(
        "  invalidMatcher = await mj.admin.updateProject({\n    name: pNum,\n    audit_matchers: { 'code-quality': ['src/'], 'doc-audit': ['../etc'] }\n  })\n}",
        "  invalidMatcher = await mj.admin.updateProject({\n    name: pNum,\n    audit_matchers: { 'code-quality': ['src/'], 'doc-audit': ['../etc'] }\n  })\n  emptyMatcher = await mj.admin.updateProject({\n    name: pNum,\n    audit_matchers: {}\n  })\n}"
      );
      fixedContent = fixedContent.replace(
        "  invalidMatcherRejected: invalidMatcher?.success === false && invalidMatcher?.code === 'VALIDATION_ERROR',",
        "  invalidMatcherRejected: invalidMatcher?.success === false && invalidMatcher?.code === 'VALIDATION_ERROR',\n  emptyMatcherRejected: emptyMatcher?.success === false && emptyMatcher?.code === 'VALIDATION_ERROR',"
      );
    }
    if (!fixedContent.includes('| `emptyMatcherRejected`')) {
      fixedContent = fixedContent.replace(
        '| `invalidMatcherRejected` | `true`   |',
        '| `invalidMatcherRejected` | `true`   |\n| `emptyMatcherRejected`   | `true`   |'
      );
    }
  }
  return fixedContent;
}
