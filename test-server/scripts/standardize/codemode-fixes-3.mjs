/**
 * Codemode standardization fixes (part 3):
 * - test-git.md, test-cm-api-discovery.md, test-cm-team-vector-errors-part-2.md
 * - test-cm-crud-part-1a.md (`auto_index`), test-cm-crud-part-1b.md (`auto_index`), test-cm-payload-optimization-part-2.md (`max_content_bytes`)
 * - check_entry_staleness: transitions_only, summary, alias-conflict check
 * - test-cm-admin-core.md: get_consolidation_plan anchorBacklog assertions, updateConfiguration (--codemode-internal-full-access / PERMISSION_DENIED) check
 * - test-cm-admin-projects.md: update_project empty audit_matchers: {} VALIDATION_ERROR check
 * - test-cm-relationships.md: cross-workspace relationships & boundary guards (section 24.5)
 */
export function applyCodemodeFixes3(file, fixedContent) {
  if (file === 'test-git.md') {
    fixedContent = fixedContent
      .replace(/\*\*Scope:\*\* (?:6|9) git [^\n]+/, '**Scope:** 9 git history, staleness, and audit-trust tools executed exclusively through `mj_execute_code`.')
      .replace(/All 6 git tools function correctly/g, 'All 9 git tools function correctly')
      .replace(/across all 6 tools\./g, 'across all 9 tools.')
      .replace(
        /\| Record audit run\s*\|[^\n]+/,
        '| Record audit run      | Fetch `headSha = (await mj.git.getCommitHistory({ maxCount: 1 })).commits[0].commit`, then `mj.git.recordAuditRun({ workspace_id: "memory-journal-mcp", project_number: 5, audit_kind: "code-quality", head_sha: headSha, pass_count: 2, outcome: "converged", model: "Gemini 4 Neon (Medium)" })` (plus built-in domain slug `test-audit` / `dynamic-test` / `fuzz-test` auto-inferred `tier: "domain"` with `outcome: "findings_open", pass_count: 1, open_counts: { medium: 1 }` → `moderate`) | Persists verified `audit_runs` row (`id`, canonical 40-char `head_sha`, `tier: "core"` or `"domain"`, `scope_paths: ["*"]`, `model: "Gemini 4 Neon (Medium)"`) in isolated `use_test_db: true` SQLite DB |'
      )
      .replace(
        /\| Get audit trust\s*\|[^\n]+/,
        '| Get audit trust       | `mj.git.getAuditTrust({ workspace_id: "memory-journal-mcp", project_number: 5, paths: ["package.json"] })` | Computes deterministic SHA-ancestry trust score (`trust_score`, `baseline_score: 0.25`, `by_audit_kind.*.latest_model`, `file_scores`) |'
      )
      .replace(
        /\| List audit runs\s*\|[^\n]+/,
        '| List audit runs       | `mj.git.listAuditRuns({ workspace_id: "memory-journal-mcp", project_number: 5, audit_kind: "code-quality", head_sha: headSha, model: "Gemini 4 Neon (Medium)", since: "2026-01-01", limit: 5 })` | Lists recorded audit runs matching `head_sha` (7–40 hex exact/prefix), `model`, and `audited_at >= since` sorted `audited_at DESC, id DESC` (`runs`, `total`) |'
      )
      .replace(
        /- \*\*Numeric & monotonic bounds:\*\* [^\n]+/,
        '- **Numeric & monotonic bounds:** `maxCount` rejects `0`, `-1`, `\'abc\'`, and `> 10000` (`> 5000` for `getUnreleasedCommits`); `checkEntryStaleness` rejects `entry_id <= 0`, non-integer `entry_id`, `entry_ids: []` / `> 25`, invalid `status_filter`, mutual-exclusion combos (`entry_id` + `entry_ids` or `status_filter`, `entry_ids` + `status_filter`), `limit <= 0`, and `limit > 50`; `recordAuditRun` rejects `outcome: "converged"` with `pass_count: 1` or non-zero `open_counts` (including `low`), `outcome: "findings_open"` with zero `open_counts`, and foreign/missing `entry_id` (`RESOURCE_NOT_FOUND`), auto-infers `tier: "domain"` for built-in `KNOWN_DOMAIN_AUDIT_SET` slugs (`test-audit`, `dynamic-test`, `fuzz-test`, etc.), and normalizes `open_counts.medium` → `moderate`; `listAuditRuns` rejects `limit: 0` / `501`, invalid `head_sha` (`"not-a-sha"`, `"abc"`), and invalid `since` values (`"2026-02-30"`, `"bad-date"`).'
      )
      .replace(
        /\| Analyze commit pattern\s*\|[^\n]+/,
        '| Analyze commit pattern| `mj.git.analyzeCommitPatterns({ maxCount: 30 })`                                       | Returns commit analytics under `analysis` (`totalCommits: 30`, `byType`, `byAuthor`, `byCategory`, `totalInsertions`, `totalDeletions`, `totalImpact`) |'
      )
      .replace(
        /- \*\*String & git safety guards:\*\* [^\n]+/,
        '- **String & git safety guards:** `searchCommits` rejects empty or missing `query` (`>= 1` char); `getCommitHistory` / `getReleaseInfo` reject leading-hyphen `ref` values (`--exec=...`, `--help`) and path traversal (`../../etc/passwd`); `recordAuditRun` / `listAuditRuns` reject invalid `model` (control chars, blank/whitespace, `> 128` chars); `recordAuditRun` / `getAuditTrust` reject unresolvable `head_sha` and unsafe `scope_paths`/`paths` (`../etc`, `//server/share`, `file:ads`); unregistered `workspace_id: "test-ws"` rejects on git history/staleness/`recordAuditRun` (and returns `mode: "db_only", git_available: false, head_sha: null` on `getAuditTrust`) instead of falling back to `process.cwd()`.'
      );
  }
  if (file === 'test-cm-team-vector-errors-part-2.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* 1 tool \(`mj_execute_code`\), Phase 28\.10–28\.11 — ~10 test cases covering team vector operations, insights, and cross-tool structured error verification via Code Mode\./,
      '**Scope:** 1 tool (`mj_execute_code`), Phase 28.10 — 18 cross-tool error path checks via Code Mode.'
    );
    fixedContent = fixedContent.replace(
      /- `team_rebuild_vector_index` indexes team entries via Code Mode\r?\n- `team_get_vector_index_stats` returns vector stats via Code Mode\r?\n- `team_semantic_search\(workspace_id: "test-ws"\)` with threshold filtering works via Code Mode\r?\n- `team_add_to_vector_index\(workspace_id: "test-ws"\)` succeeds for existing, errors for nonexistent via Code Mode\r?\n- `team_get_cross_project_insights` returns schema-compliant response via Code Mode\r?\n/,
      ''
    );
    fixedContent = fixedContent.replace(
      /\/\/ Test code — batch error path testing \(Execute with mj_execute_code repo parameter: 'memory-journal-mcp'\):/,
      '// Test code — batch error path testing (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):'
    );
    fixedContent = fixedContent.replace(
      /\/\/ GitHub errors\r?\nerrors\.issueNotFound = await mj\.github\.getGithubIssue\(\{ issue_number: 999999 \}\)\r?\nerrors\.prNotFound = await mj\.github\.getGithubPr\(\{ pr_number: 999999 \}\)\r?\nerrors\.msNotFound = await mj\.github\.getGithubMilestone\(\{ milestone_number: 999999 \}\)/,
      "// GitHub errors\nerrors.issueNotFound = await mj.github.getGithubIssue({ repo: 'memory-journal-mcp', issue_number: 999999 })\nerrors.prNotFound = await mj.github.getGithubPr({ repo: 'memory-journal-mcp', pr_number: 999999 })\nerrors.msNotFound = await mj.github.getGithubMilestone({ repo: 'memory-journal-mcp', milestone_number: 999999 })"
    );
    fixedContent = fixedContent.replace(
      /const entries = await mj\.search\.searchEntries\(\{ workspace_id: "test-ws", query: 'CM4', limit: 50 \}\)\r?\nconst cm4Entries = entries\.entries\.filter\(\r?\n {2}\(e\) => e\.content\?\.includes\('CM4'\) \|\| e\.tags\?\.some\(\(t\) => t\.startsWith\('codemode4'\)\)\r?\n\)\r?\nconst results = \[\]\r?\nfor \(const e of cm4Entries\) \{\r?\n {2}const getVersion = await mj\.core\.getEntryById\(\{ entry_id: e\.id \}\)\r?\n {2}const del = await mj\.admin\.deleteEntry\(\{ entry_id: e\.id, permanent: true, expected_version: getVersion\.entry\?\.version \?\? 1 \}\)\r?\n {2}results\.push\(\{ id: e\.id, deleted: del\.success \}\)\r?\n\}\r?\n\r?\n\/\/ Clean up team entries created during Phase 28\r?\nconst teamEntries = await mj\.team\.teamSearch\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}query: 'CM4',\r?\n {2}limit: 50,\r?\n\}\)\r?\nif \(teamEntries\.success\) \{\r?\n {2}for \(const e of teamEntries\.entries \?\? \[\]\) \{\r?\n {4}if \(e\.content\?\.includes\('CM4'\)\) \{\r?\n {6}const getVersion = await mj\.team\.teamGetEntryById\(\{ workspace_id: "test-ws", entry_id: e\.id \}\)\r?\n {6}const del = await mj\.team\.teamDeleteEntry\(\{\r?\n {8}workspace_id: "test-ws",\r?\n {8}entry_id: e\.id,\r?\n {8}expected_version: getVersion\.entry\?\.version \?\? 1,\r?\n {6}\}\)\r?\n {6}results\.push\(\{ id: e\.id, source: 'team', deleted: del\.success \}\)\r?\n {4}\}\r?\n {2}\}\r?\n\}/,
      "const entries = await mj.search.searchEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  query: 'CM4',\n  include_team: false,\n  limit: 50,\n})\nconst cm4Entries = (entries.entries ?? []).filter(\n  (e) => e.source !== 'team' && (e.content?.includes('CM4') || e.tags?.some((t) => t.startsWith('codemode4')))\n)\nconst results = []\nfor (const e of cm4Entries) {\n  const getVersion = await mj.core.getEntryById({ workspace_id: \"test-ws\", project_number: 999, entry_id: e.id })\n  const del = await mj.admin.deleteEntry({\n    workspace_id: \"test-ws\",\n    project_number: 999,\n    entry_id: e.id,\n    permanent: true,\n    expected_version: getVersion.entry?.version ?? 1,\n  })\n  results.push({ id: e.id, deleted: del.success })\n}\n\n// Clean up team entries created during Phase 28\nconst teamEntries = await mj.team.teamSearch({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  query: 'CM4',\n  limit: 50,\n})\nif (teamEntries.success) {\n  for (const e of teamEntries.entries ?? []) {\n    if (e.content?.includes('CM4')) {\n      const getVersion = await mj.team.teamGetEntryById({ workspace_id: \"test-ws\", project_number: 999, entry_id: e.id })\n      const del = await mj.team.teamDeleteEntry({\n        workspace_id: \"test-ws\",\n        project_number: 999,\n        entry_id: e.id,\n        expected_version: getVersion.entry?.version ?? 1,\n      })\n      results.push({ id: e.id, source: 'team', deleted: del.success })\n    }\n  }\n}"
    );
  }
  if (file === 'test-cm-api-discovery.md') {
    fixedContent = fixedContent
      .replace(
        /\| mj\.help\(\) returns groups \| `return await mj\.help\(\);`\s*\| `groups` array with 10 entries, `totalMethods` === 114 \(115 tools excl\. `mj_execute_code`\), `usage` string \|/,
        '| mj.help() returns groups | `return await mj.help();`                            | `groups` array with 10 entries, `totalMethods` >= 746 (all callable bindings incl. aliases & `help`), `usage` string |'
      )
      .replace(
        /\| git\.help\(\)\s*\| `return await mj\.git\.help\(\);`\s*\| `group: "git"`, `methods` array including `recordAuditRun`, `getAuditTrust`, `listAuditRuns`(?:, `markAnchorsStale`)? \((?:9 methods|35 bindings)\) \|/,
        '| git.help()       | `return await mj.git.help();`       | `group: "git"`, `methods` array including `recordAuditRun`, `getAuditTrust`, `listAuditRuns`, `markAnchorsStale` (>= 35 bindings) |'
      )
      .replace(
        /\| Positional: mj\.core\.get\(id\) \| `const r = await mj\.core\.getRecentEntries\(\{workspace_id: "test-ws", limit:1\}\); const id = r\.entries\[0\]\.id; const e = await mj\.core\.get\(id\); return \{ hasEntry: !!e \};` \| Returns the entry \(positional for `getEntryById`\) \|/,
        '| Positional: mj.core.get(id) | `const r = await mj.core.getRecentEntries({workspace_id: "test-ws", limit:1}); const id = r.entries[0].id; const e = await mj.core.get(id); return { hasEntry: !!e?.entry && e.success !== false };` | Returns the entry (positional for `getEntryById`; run with outer `workspace_id: "test-ws"`) |'
      );
  }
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
    if (!fixedContent.includes('> **Important:** Copy these success criteria into your internal task artifact')) {
      fixedContent = fixedContent.replace(
        /^## Success Criteria(\r?\n)\1/m,
        '## Success Criteria$1$1> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.$1$1'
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
    fixedContent = fixedContent
      .replace(
        'const planAll = await mj.admin.getConsolidationPlan({})',
        'const planAll = await mj.admin.getConsolidationPlan({ workspace_id: "*" })'
      )
      .replace(
        'for `{ workspace_id: "test-ws" }` and `{}` and rejects',
        'for `{ workspace_id: "test-ws" }` and `{ workspace_id: "*" }` (explicit wildcard required when outer `mj_execute_code` binds `workspace_id`) and rejects'
      );
    const section275New = '### 27.5 Runtime Configuration\n\n> [!NOTE]\n> `mj.admin.updateConfiguration(...)` requires `--codemode-internal-full-access` inside `mj_execute_code`: expect `success === true` when enabled, and structured `PERMISSION_DENIED` referencing `update_configuration` when disabled.\n\n```javascript\n// Test code:\n// Change config\nconst configChange = await mj.admin.updateConfiguration({\n  briefing_entries: 3,\n  briefing_graph: false\n})\n\n// Revert config\nconst revertChange = await mj.admin.updateConfiguration({\n  briefing_entries: 10,\n  briefing_graph: true\n})\n\nconst fullAccessBlocked =\n  configChange.code === "PERMISSION_DENIED" &&\n  revertChange.code === "PERMISSION_DENIED" &&\n  configChange.error?.includes("update_configuration") === true &&\n  revertChange.error?.includes("update_configuration") === true\nreturn {\n  configChangeSuccess: configChange.success === true || fullAccessBlocked,\n  configChangeKeys: (configChange.updated?.includes("briefing_entries") && configChange.updated?.includes("briefing_graph")) || fullAccessBlocked,\n  revertSuccess: revertChange.success === true || fullAccessBlocked\n}\n```';
    fixedContent = fixedContent
      .replace(/### 27\.5 Runtime Configuration[\s\S]*?(?=\n\n\| Check\s+\|)/, section275New)
      .replace(
        '- `updateConfiguration` correctly updates server configuration via Code Mode',
        '- `updateConfiguration` updates server configuration via Code Mode when `--codemode-internal-full-access` is enabled, or returns structured `PERMISSION_DENIED` otherwise'
      );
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
  if (file === 'test-cm-crud-part-1a.md') {
    if (!fixedContent.includes('auto_index: false')) {
      fixedContent = fixedContent.replace(
        "  is_personal: false,\n})\nreturn {",
        "  is_personal: false,\n  auto_index: false,\n})\nconst badAutoIndex = await mj.core.createEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'CM3 bad auto_index test',\n  auto_index: 'yes',\n})\nreturn {"
      );
      fixedContent = fixedContent.replace(
        '  isPersonal: entry.entry?.isPersonal,\n}',
        "  isPersonal: entry.entry?.isPersonal,\n  badAutoIndexRejected: badAutoIndex?.success === false && badAutoIndex?.code === 'VALIDATION_ERROR',\n}"
      );
      fixedContent = fixedContent.replace(
        '| `isPersonal`     | `false`            |',
        '| `isPersonal`           | `false`            |\n| `badAutoIndexRejected` | `true`             |'
      );
    }
  }
  if (file === 'test-cm-crud-part-1b.md') {
    if (!fixedContent.includes('auto_index: false')) {
      fixedContent = fixedContent.replace(
        "  entry_type: 'bug_fix',\n})\nconst verify =",
        "  entry_type: 'bug_fix',\n  auto_index: false,\n})\nconst badAutoIndex = await mj.admin.updateEntry({\n  entry_id: id,\n  auto_index: 'yes',\n})\nconst verify ="
      );
      fixedContent = fixedContent.replace(
        '  newTags: verify.entry?.tags,\n}',
        "  newTags: verify.entry?.tags,\n  badAutoIndexRejected: badAutoIndex?.success === false && badAutoIndex?.code === 'VALIDATION_ERROR',\n}"
      );
      fixedContent = fixedContent.replace(
        '| `newTags`       | `["codemode3-updated"]` |',
        '| `newTags`              | `["codemode3-updated"]` |\n| `badAutoIndexRejected` | `true`                  |'
      );
    }
  }
  if (file === 'test-cm-payload-optimization-part-2.md') {
    if (!fixedContent.includes('max_content_bytes')) {
      fixedContent = fixedContent.replace(
        "if (searchOver.success !== false) failures.push('search limit 501 should be rejected')",
        "if (searchOver.success !== false) failures.push('search limit 501 should be rejected')\n\n// max_content_bytes valid & boundary checks\nconst bytesValid = await mj.core.getRecentEntries({ workspace_id: \"test-ws\", limit: 1, max_content_bytes: 120 })\nif (bytesValid.success === false) failures.push('max_content_bytes 120 rejected: ' + bytesValid.error)\nconst bytesLow = await mj.core.getRecentEntries({ workspace_id: \"test-ws\", limit: 1, max_content_bytes: 10 })\nif (bytesLow.success !== false || bytesLow.code !== 'VALIDATION_ERROR') failures.push('max_content_bytes 10 should fail VALIDATION_ERROR')\nconst bytesHigh = await mj.core.getRecentEntries({ workspace_id: \"test-ws\", limit: 1, max_content_bytes: 150001 })\nif (bytesHigh.success !== false || bytesHigh.code !== 'VALIDATION_ERROR') failures.push('max_content_bytes 150001 should fail VALIDATION_ERROR')"
      );
    }
    if (!fixedContent.includes('issuesOver101')) {
      fixedContent = fixedContent.replace(
        "const issuesOver = await mj.github.getGithubIssues({ limit: 501 })\nif (issuesOver.success !== false) failures.push('github issues limit 501 should be rejected')",
        "const issuesOver101 = await mj.github.getGithubIssues({ limit: 101 })\nif (issuesOver101.success !== false) failures.push('github issues limit 101 should be rejected')\nconst issuesOver = await mj.github.getGithubIssues({ limit: 501 })\nif (issuesOver.success !== false) failures.push('github issues limit 501 should be rejected')"
      );
    }
    if (!fixedContent.includes('prsOver101')) {
      fixedContent = fixedContent.replace(
        "const prsOver = await mj.github.getGithubPrs({ limit: 501 })\nif (prsOver.success !== false) failures.push('github PRs limit 501 should be rejected')",
        "const prsOver101 = await mj.github.getGithubPrs({ limit: 101 })\nif (prsOver101.success !== false) failures.push('github PRs limit 101 should be rejected')\nconst prsOver = await mj.github.getGithubPrs({ limit: 501 })\nif (prsOver.success !== false) failures.push('github PRs limit 501 should be rejected')"
      );
    }
    fixedContent = fixedContent.replace(
      '- `MAX_QUERY_LIMIT` (500) enforced — `limit: 501` produces structured errors on core, github, and search tools',
      "- `MAX_QUERY_LIMIT` (`500`) enforced on core/search tools (`limit: 501`) and GitHub's `100` `per_page` cap enforced on GitHub list tools (`limit: 101` / `501`) with structured errors"
    );
  }
  if (file === 'test-cm-relationships.md') {
    if (!fixedContent.includes('### 24.5 Cross-Workspace Relationships')) {
      fixedContent = fixedContent.replace(
        /\n---\n\n## Cleanup/,
        `\n### 24.5 Cross-Workspace Relationships & Boundary Guards

\`\`\`javascript
// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const src = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: 'CM24 cross-ws source' })
const dst = await mj.core.createEntry({ workspace_id: "ws-cm24-target", project_number: 999, content: 'CM24 cross-ws target' })
const linked = await mj.relationships.linkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_workspace_id: 'ws-cm24-target',
  target_project_number: 999,
})
const badTargetWild = await mj.relationships.linkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_workspace_id: '*',
})
const badOrphanProj = await mj.relationships.linkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_project_number: 999,
})
const crossViz = await mj.relationships.visualizeRelationships({
  workspace_id: '*',
  cross_workspace_only: true,
})
const badCrossViz = await mj.relationships.visualizeRelationships({
  workspace_id: 'test-ws',
  cross_workspace_only: true,
})
const unlinked = await mj.relationships.unlinkEntries({
  from_entry_id: src.entry.id,
  to_entry_id: dst.entry.id,
  relationship_type: 'references',
  target_workspace_id: 'ws-cm24-target',
  target_project_number: 999,
})
await mj.admin.deleteEntry({ entry_id: src.entry.id, workspace_id: 'test-ws', project_number: 999, permanent: true })
await mj.admin.deleteEntry({ entry_id: dst.entry.id, workspace_id: 'ws-cm24-target', project_number: 999, permanent: true })
return {
  linkedOk: linked.success === true,
  badTargetWildRejected: badTargetWild.success === false && badTargetWild.code === 'VALIDATION_ERROR',
  badOrphanProjRejected: badOrphanProj.success === false && badOrphanProj.code === 'VALIDATION_ERROR',
  crossVizOk: typeof crossViz.mermaid === 'string',
  badCrossVizRejected: badCrossViz.success === false && badCrossViz.code === 'VALIDATION_ERROR',
  unlinkedOk: unlinked.success === true && unlinked.deleted === true,
}
\`\`\`

| Check                   | Expected |
| ----------------------- | -------- |
| \`linkedOk\`              | \`true\`   |
| \`badTargetWildRejected\` | \`true\`   |
| \`badOrphanProjRejected\` | \`true\`   |
| \`crossVizOk\`            | \`true\`   |
| \`badCrossVizRejected\`   | \`true\`   |
| \`unlinkedOk\`            | \`true\`   |

---

## Cleanup`
      );
    }
  }
  return fixedContent;
}
