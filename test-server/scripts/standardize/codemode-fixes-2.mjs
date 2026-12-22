export function applyCodemodeFixes2(file, fixedContent) {
  if (file === 'test-cm-crud-advanced-part-2.md') {
    fixedContent = fixedContent.replace(
      /\/\/ NOTE: To test this properly, you must provide `workspace_id: "test-ws"` as a parameter\r?\n\/\/ to the OUTER `mj_execute_code` schema, NOT inside this javascript payload\./,
      '// NOTE: To test this properly, you must provide `workspace_id: "test-ws"` and `project_number: 999` as parameters\n// to the OUTER `mj_execute_code` schema, NOT inside this javascript payload.'
    );
    fixedContent = fixedContent.replace(
      /\/\/ Deliberately omitting workspace_id here to test auto-injection from the wrapper/,
      '// Deliberately omitting workspace_id and project_number here to test auto-injection from the wrapper'
    );
    fixedContent = fixedContent.replace(
      /injectedProjectNumber: injected\.projectNumber === 5/,
      'injectedProjectNumber: injected.projectNumber === 999'
    );
    fixedContent = fixedContent.replace(
      /const b = await mj\.admin\.batchCreateEntries\(\{\r?\n {2}entries: \[\r?\n {4}\{ workspace_id: "test-ws", content: 'Pagination 1' \},\r?\n {4}\{ workspace_id: "test-ws", content: 'Pagination 2' \}\r?\n {2}\]\r?\n\}\)\r?\n\r?\n\/\/ Page 1 \(limit 1\)\r?\nconst page1 = await mj\.core\.getRecentEntries\(\{ workspace_id: "test-ws", limit: 1 \}\)\r?\n\/\/ Page 2 \(limit 10\)\r?\nconst page2 = await mj\.core\.getRecentEntries\(\{ workspace_id: "test-ws", cursor: page1\.next_cursor, limit: 10 \}\)\r?\n\r?\n\/\/ Cleanup\r?\nawait mj\.admin\.batchDeleteEntries\(\{ entry_ids: b\.entryIds \}\)/,
      'const b = await mj.admin.batchCreateEntries({\n  entries: [\n    { workspace_id: "ws-pagination", project_number: 999, content: \'Pagination 1\' },\n    { workspace_id: "ws-pagination", project_number: 999, content: \'Pagination 2\' }\n  ]\n})\n\n// Page 1 (limit 1)\nconst page1 = await mj.core.getRecentEntries({ workspace_id: "ws-pagination", limit: 1 })\n// Page 2 (limit 10)\nconst page2 = await mj.core.getRecentEntries({ workspace_id: "ws-pagination", cursor: page1.next_cursor, limit: 10 })\n\n// Cleanup\nawait mj.admin.batchDeleteEntries({ entry_ids: b.entryIds, workspace_id: "ws-pagination", project_number: 999, permanent: true })'
    );
    fixedContent = fixedContent.replace(
      /\/\/ NOTE: To test this properly, you must provide `auto_version: true` as a parameter\r?\n\/\/ to the OUTER `mj_execute_code` schema\.\r?\n\r?\nconst entry = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: 'Auto version test' \}\)/,
      '// NOTE: To test this properly, you must provide `workspace_id: "test-ws"`, `project_number: 999`, and `auto_version: true` as parameters\n// to the OUTER `mj_execute_code` schema.\n\nconst entry = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: \'Auto version test\' })'
    );
    fixedContent = fixedContent.replace(
      /\/\/ Provide workspace_id as a string instead of a number\r?\nconst entry = await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}content: 'String resolve test'\r?\n\}\)\r?\n\r?\n\/\/ Cleanup\r?\nawait mj\.admin\.deleteEntry\(\{ entry_id: entry\.id, permanent: true \}\)\r?\n\r?\nreturn \{\r?\n {2}stringResolveSuccess: entry\.success,\r?\n {2}resolvedProjectNumber: entry\.projectNumber === 5\r?\n\}\r?\n```\r?\n\r?\n\| Check {19}\| Expected \|\r?\n\| ----------------------- \| -------- \|\r?\n\| `stringResolveSuccess` {2}\| `true` {3}\|\r?\n\| `resolvedProjectNumber` \| `true` {3}\|/,
      '// Provide workspace_id as a string with explicit project_number, and also verify numeric workspace_id string coercion\nconst entry = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  content: \'String resolve test\'\n})\nconst numericEntry = await mj.core.createEntry({\n  workspace_id: 5,\n  project_number: 999,\n  content: \'Numeric workspace_id resolve test\'\n})\n\n// Cleanup\nawait mj.admin.deleteEntry({ entry_id: entry.id, workspace_id: "test-ws", project_number: 999, permanent: true })\nawait mj.admin.deleteEntry({ entry_id: numericEntry.id, workspace_id: 5, project_number: 999, permanent: true })\n\nreturn {\n  stringResolveSuccess: entry.success,\n  resolvedProjectNumber: entry.projectNumber === 999,\n  numericResolveSuccess: numericEntry.success,\n  numericWorkspaceCoerced: numericEntry.workspaceId === "5"\n}\n```\n\n| Check                     | Expected |\n| ------------------------- | -------- |\n| `stringResolveSuccess`    | `true`   |\n| `resolvedProjectNumber`   | `true`   |\n| `numericResolveSuccess`   | `true`   |\n| `numericWorkspaceCoerced` | `true`   |'
    );
  }
  if (file === 'test-cm-search-part-2.md') {
    fixedContent = fixedContent.replace(
      /await mj\.core\.createEntry\(\{\r?\n> {3}workspace_id: "test-ws",\r?\n> {3}content: "This is a test's string with 100% coverage",/,
      'await mj.core.createEntry({\n>   workspace_id: "test-ws",\n>   project_number: 999,\n>   content: "This is a test\'s string with 100% coverage",'
    );
    fixedContent = fixedContent.replace(
      /### 21\.3 Cross-DB Search\r?\n\r?\n```javascript\r?\n\/\/ Test code:\r?\nconst results = await mj\.search\.searchEntries\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}query: 'architecture',\r?\n {2}limit: 20,\r?\n\}\)\r?\nconst sources = results\.entries\.map\(\(e\) => e\.source\)\r?\nreturn \{\r?\n {2}totalResults: results\.entries\.length,\r?\n {2}hasPersonal: sources\.includes\('personal'\),\r?\n {2}hasTeam: sources\.includes\('team'\),\r?\n\}\r?\n```\r?\n\r?\n\| Check {10}\| Expected {5}\|\r?\n\| -------------- \| ------------ \|\r?\n\| `totalResults` \| ≥ 2 {10}\|\r?\n\| `hasPersonal` {2}\| `true` \(S1\) {2}\|\r?\n\| `hasTeam` {6}\| `true` \(S11\) \|/,
      '### 21.3 Cross-DB Search\n\n```javascript\n// Test code (pass project_number: 999 so active projectRegistry unlocks team DB merging):\nconst results = await mj.search.searchEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  query: \'auth*\',\n  limit: 20,\n})\nconst mirrored = await mj.search.searchEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  query: \'architecture\',\n  limit: 20,\n})\nconst sources = results.entries.map((e) => e.source)\nreturn {\n  totalResults: results.entries.length,\n  hasPersonal: sources.includes(\'personal\'),\n  hasTeam: sources.includes(\'team\'),\n  mirroredResults: mirrored.entries.length,\n  hasAlsoInTeam: mirrored.entries.some((e) => typeof e.alsoInTeam === \'number\'),\n}\n```\n\n| Check             | Expected                                                                              |\n| ----------------- | ------------------------------------------------------------------------------------- |\n| `totalResults`    | ≥ 2                                                                                   |\n| `hasPersonal`     | `true` (S1, S8)                                                                       |\n| `hasTeam`         | `true` (S12, S16 — non-mirrored team hits)                                            |\n| `mirroredResults` | ≥ 2 (S1, S11)                                                                         |\n| `hasAlsoInTeam`   | `true` (S11 `share_with_team: true` mirror collapses onto personal with `alsoInTeam`) |'
    );
    fixedContent = fixedContent.replace(
      /const withProject = await mj\.search\.searchByDateRange\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}start_date: '2026-01-01',\r?\n {2}end_date: '2026-12-31',\r?\n\}\)/,
      'const withProject = await mj.search.searchByDateRange({\n  workspace_id: "test-ws",\n  project_number: 999,\n  start_date: \'2026-01-01\',\n  end_date: \'2026-12-31\',\n})'
    );
    fixedContent = fixedContent.replace(
      /\| `projectCount`[ \t]*\| ≥ 0 \(entries linked to workspace test-ws\)[ \t]*\|/,
      '| `projectCount`    | ≥ 1 (entries linked to workspace test-ws / project 999, including team) |'
    );
    fixedContent = fixedContent.replace(
      /^- search_entries supports compact, max_content_chars(?:, max_content_bytes)?, include_neighbors/m,
      '- search_entries supports compact, max_content_chars, max_content_bytes, include_neighbors'
    );
  }
  if (file === 'test-cm-search-advanced-part-2a.md') {
    fixedContent = fixedContent.replace(
      /const tsRecent = await mj\.core\.getRecentEntries\(\{\s*workspace_id:\s*"test-ws",(?:\s*project_number:\s*999,)?\s*limit:\s*5\s*\}\)/,
      'const tsRecent = await mj.core.getRecentEntries({ workspace_id: "test-ws", project_number: 999, limit: 5 })'
    );
    fixedContent = fixedContent.replace(
      /(\r?\n {2}\{\s*workspace_id:\s*"test-ws",|\{\r?\n {2}workspace_id:\s*"test-ws",)(?!\s*project_number:)/g,
      '$1\n  project_number: 999,'
    );
    fixedContent = fixedContent.replace(
      /await mj\.admin\.deleteEntry\(\{\s*entry_id:\s*(e[123]\.entry\.id),\s*permanent:\s*true\s*\}\)/g,
      'await mj.admin.deleteEntry({ entry_id: $1, workspace_id: "test-ws", project_number: 999, permanent: true })'
    );
    fixedContent = fixedContent.replace(
      /searchTimestamp:\s*\{\s*noScores:\s*tsSearch\.entries\?\.every\(\(e\)\s*=>\s*e\.importanceScore\s*===\s*undefined\),?\s*\},/,
      'searchTimestamp: {\n    hasScores: tsSearch.entries?.every((e) => typeof e.importanceScore === \'number\'),\n  },'
    );
    fixedContent = fixedContent.replace(
      /\| `searchTimestamp\.noScores`\s*\|\s*`true` — no `importanceScore` \(zero overhead\)\s*\|/,
      '| `searchTimestamp.hasScores`        | `true` — `search_entries` always includes `importanceScore` |'
    );
  }
  if (file === 'test-cm-search-advanced-part-2b.md') {
    fixedContent = fixedContent.replace(
      /^- Default `sort_by` \(`timestamp`\) produces zero overhead — no `importanceScore` field present$/m,
      '- Default `sort_by` (`timestamp`) produces zero overhead on `get_recent_entries` and `search_by_date_range` — no `importanceScore` field present (`search_entries` always attaches `importanceScore`)'
    );
  }
  if (file === 'test-cm-orchestration.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code \(Execute with mj_execute_code repo parameter: 'memory-journal-mcp'\):/g,
      '// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):'
    );
    fixedContent = fixedContent.replace(
      /const issues = await mj\.github\.getGithubIssues\(\{ limit: 3 \}\)/,
      "const issues = await mj.github.getGithubIssues({ repo: 'memory-journal-mcp', limit: 3 })"
    );
  }
  if (file === 'test-cm-relationships.md') {
    fixedContent = fixedContent.replace(
      /hasLegend:\s*!!viz\.legend,/,
      'hasNodes: Array.isArray(viz.nodes) && viz.nodes.length > 0,\n  hasEdges: Array.isArray(viz.edges),'
    );
    fixedContent = fixedContent.replace(
      /\| `hasLegend`[ \t]*\| `true`[ \t]*\|/,
      '| `hasNodes`    | `true`   |\n| `hasEdges`    | `true`   |'
    );
    fixedContent = fixedContent.replace(
      /- `visualize_relationships` returns Mermaid with legend, supports tags\/depth\/limit filters/,
      '- `visualize_relationships` returns Mermaid with `nodes`/`edges`, supports tags/depth/limit filters'
    );
    fixedContent = fixedContent.replace(
      /const cmEntries = await mj\.search\.searchEntries\(\{\s*workspace_id:\s*"test-ws",\s*(?:project_number:\s*999,\s*)?query:\s*'Code\s*Mode',\s*limit:\s*50\s*\}\)/,
      'const cmEntries = await mj.search.searchEntries({ workspace_id: "test-ws", project_number: 999, tags: [\'codemode-test\', \'codemode-pipeline-test\'], limit: 50 })'
    );
    fixedContent = fixedContent.replace(
      /if \(\r?\n\s*e\.content\?\.includes\('Code Mode'\) &&\r?\n\s*\(e\.tags\?\.includes\('codemode-test'\) \|\| e\.tags\?\.includes\('codemode-pipeline-test'\)\)\r?\n\s*\)/,
      'if (e.tags?.includes(\'codemode-test\') || e.tags?.includes(\'codemode-pipeline-test\'))'
    );
    fixedContent = fixedContent.replace(
      /const del = await mj\.admin\.deleteEntry\(\{\s*entry_id:\s*e\.id,\s*permanent:\s*true\s*\}\)/,
      'const del = await mj.admin.deleteEntry({ entry_id: e.id, workspace_id: "test-ws", project_number: 999, permanent: true })'
    );
  }

  if (file === 'test-cm-io.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code:\r?\nconst MOCK_DIR = '\/workspace\/memory-journal-mcp\/test-server\/codemode\/cm_test_export'\r?\n\r?\n\/\/ Export 5 entries to temporary directory\r?\nconst exportResult = await mj\.io\.exportMarkdown\(\{\r?\n {2}output_dir: MOCK_DIR,\r?\n {2}limit: 5,\r?\n\}\)\r?\n\r?\n\/\/ Run dry-run import on the sandbox folder\r?\nconst importResult = await mj\.io\.importMarkdown\(\{\r?\n {2}source_dir: MOCK_DIR,\r?\n {2}dry_run: true,\r?\n\}\)\r?\n\r?\n\/\/ Path Traversal Security\r?\nconst traversal = await mj\.io\.exportMarkdown\(\{\r?\n {2}output_dir: '\.\.\/\.\.\/\.\.\/etc\/shadow',\r?\n {2}limit: 1,\r?\n\}\)/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder afterward):\nconst MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_test_export'\n\n// Export 5 entries to temporary directory\nconst exportResult = await mj.io.exportMarkdown({\n  output_dir: MOCK_DIR,\n  limit: 5,\n})\nif (!exportResult.success) return { success: false, error: exportResult.error }\n\n// Run dry-run import on the sandbox folder\nconst importResult = await mj.io.importMarkdown({\n  source_dir: MOCK_DIR,\n  dry_run: true,\n})\nif (!importResult.success) return { success: false, error: importResult.error }\n\n// Path Traversal Security\nconst traversal = await mj.io.exportMarkdown({\n  output_dir: '../../../etc/shadow',\n  limit: 1,\n})"
    );
    fixedContent = fixedContent.replace(
      /\/\/ Test code:\r?\nconst MOCK_DIR = '\/workspace\/memory-journal-mcp\/test-server\/codemode\/cm_test_export'\r?\n\r?\n\/\/ Note: Test depends on some files existing in the mock dir\r?\nconst externalResult = await mj\.io\.importExternal\(\{\r?\n {2}source_dir: MOCK_DIR,\r?\n {2}source_format: 'notion',\r?\n {2}dry_run: true,\r?\n\}\)/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute the same throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder after Phase 26.3):\nconst MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_test_export'\n\n// Note: Test depends on some files existing in the mock dir\nconst externalResult = await mj.io.importExternal({\n  source_dir: MOCK_DIR,\n  source_format: 'notion',\n  dry_run: true,\n})\nif (!externalResult.success) return { success: false, error: externalResult.error }"
    );
    fixedContent = fixedContent.replace(
      /- `exportMarkdown` cleanly halts and throws structured errors attempting dir traversal or lacking `ALLOWED_IO_ROOTS` permission\./,
      "- `exportMarkdown` cleanly halts and returns structured errors (`success: false`, `code: 'PATH_TRAVERSAL'`) when attempting dir traversal or lacking `ALLOWED_IO_ROOTS` permission."
    );
  }
  if (file === 'test-cm-admin-projects.md') {
    // [INVARIANT] Must run before the next replace, which matches the normalized register.project?.name assignment.
    fixedContent = fixedContent.replace(/const pNum = register\.projectNumber/g, "const pNum = register.project?.name");
    fixedContent = fixedContent.replace(
      /\/\/ Test code \(if ALLOWED_IO_ROOTS excludes \/tmp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root\):\r?\n\/\/ 1\. Register project\r?\nconst register = await mj\.admin\.registerProject\(\{\r?\n {2}name: 'test-codemode-project',\r?\n {2}absolute_path: '\/tmp\/test-codemode-project',\r?\n {2}project_number: 99991\r?\n\}\)\r?\nconst pNum = register\.project\?\.name/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /tmp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root):\n// 1. Register project with audit_profile + audit_matchers\nconst register = await mj.admin.registerProject({\n  name: 'test-codemode-project',\n  absolute_path: '/tmp/test-codemode-project',\n  project_number: 99991,\n  audit_profile: ['doc-audit'],\n  audit_matchers: { 'doc-audit': ['docs/'] }\n})\nconst pNum = register.project?.name"
    );
    fixedContent = fixedContent.replace(
      /\/\/ 3\. Update project\r?\nlet updateP = null\r?\nif \(pNum\) \{\r?\n {2}updateP = await mj\.admin\.updateProject\(\{\r?\n {4}name: pNum,\r?\n {4}absolute_path: '\/tmp\/test-codemode-project-v2'\r?\n {2}\}\)\r?\n\}/,
      "// 3. Update project (including clearing audit_matchers: null and checking Big Four / traversal rejection)\nlet updateP = null\nlet invalidMatcher = null\nif (pNum) {\n  updateP = await mj.admin.updateProject({\n    name: pNum,\n    absolute_path: '/tmp/test-codemode-project-v2',\n    audit_matchers: null\n  })\n  invalidMatcher = await mj.admin.updateProject({\n    name: pNum,\n    audit_matchers: { 'code-quality': ['src/'], 'doc-audit': ['../etc'] }\n  })\n}"
    );
    fixedContent = fixedContent.replace(
      / {2}hasProjectNumber: !!pNum,/,
      "  hasProjectNumber: register.project?.project_number === 99991,"
    );
    fixedContent = fixedContent.replace(
      / {2}getSuccess: getP\?\.success,\r?\n {2}updateSuccess: updateP\?\.success,\r?\n {2}listCount: Object\.keys\(listP\.projects \?\? \{\}\)\.length > 0,\r?\n {2}deleteSuccess: deleteP\?\.success/,
      "  getSuccess: getP?.success,\n  hasMatchersOnGet: Array.isArray(getP?.project?.audit_matchers?.['doc-audit']),\n  updateSuccess: updateP?.success,\n  clearedMatchers: updateP?.project?.audit_matchers === undefined,\n  invalidMatcherRejected: invalidMatcher?.success === false && invalidMatcher?.code === 'VALIDATION_ERROR',\n  listCount: Object.keys(listP.projects ?? {}).length > 0,\n  deleteSuccess: deleteP?.success"
    );
    fixedContent = fixedContent.replace(
      /\| `getSuccess`[ \t]*\| `true`[ \t]*\|\r?\n\| `updateSuccess`[ \t]*\| `true`[ \t]*\|\r?\n\| `listCount`[ \t]*\| `true`[ \t]*\|\r?\n\| `deleteSuccess`[ \t]*\| `true`[ \t]*\|/,
      "| `getSuccess`             | `true`   |\n| `hasMatchersOnGet`       | `true`   |\n| `updateSuccess`          | `true`   |\n| `clearedMatchers`        | `true`   |\n| `invalidMatcherRejected` | `true`   |\n| `listCount`              | `true`   |\n| `deleteSuccess`          | `true`   |"
    );
  }
  if (file === 'test-cm-team-admin-core.md') {
    fixedContent = fixedContent.replace(
      /const r = await mj\.team\.teamGetRecent\(\{ workspace_id: "test-ws", limit: 1 \}\)\r?\nif \(!r\.success\) return \{ success: false, error: r\.error \}\r?\nconst id = r\.entries\[0\]\.id\r?\n\r?\nconst updated = await mj\.team\.teamUpdateEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}entry_id: id,\r?\n {2}content: 'CM4 updated team content',\r?\n {2}tags: \['cm4-updated-team'\],\r?\n\}\)/,
      "const created = await mj.team.teamCreateEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'CM4 initial team content',\n})\nif (!created.success) return { success: false, error: created.error }\nconst id = created.entry.id\n\nconst updated = await mj.team.teamUpdateEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: id,\n  content: 'CM4 updated team content',\n  tags: ['cm4-updated-team'],\n  entry_type: 'technical_note',\n})"
    );
    fixedContent = fixedContent.replace(
      /\/\/ Merge tags\r?\nawait mj\.team\.teamCreateEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}content: 'CM4 merge source',\r?\n {2}tags: \['cm4-team-old'\],\r?\n\}\)/,
      "// Merge tags\nconst mergeSource = await mj.team.teamCreateEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'CM4 merge source',\n  tags: ['cm4-team-old'],\n})"
    );
    fixedContent = fixedContent.replace(
      /\/\/ Clean up\r?\nawait mj\.team\.teamDeleteEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}entry_id: toDelete\.entry\.id,\r?\n\}\)/,
      "// Clean up temporary test entries (preserving S1-S17 seed fixtures)\nawait mj.team.teamDeleteEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: id,\n})\nawait mj.team.teamDeleteEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: mergeSource.entry.id,\n})\nawait mj.team.teamDeleteEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: toDelete.entry.id,\n})"
    );
    fixedContent = fixedContent.replace(
      / {2}contentUpdated: verify\.entry\?\.content === 'CM4 updated team content',\r?\n {2}mergeSuccess: merged\.success,/,
      "  contentUpdated: verify.entry?.content === 'CM4 updated team content',\n  typeUpdated: verify.entry?.entryType === 'technical_note',\n  mergeSuccess: merged.success,"
    );
    fixedContent = fixedContent.replace(
      /\| `contentUpdated`[ \t]*\| `true`[ \t]*\|\r?\n\| `mergeSuccess`[ \t]*\| `true`[ \t]*\|/,
      "| `contentUpdated`    | `true`   |\n| `typeUpdated`       | `true`   |\n| `mergeSuccess`      | `true`   |"
    );
  }
  if (file === 'test-cm-team-admin-part-2.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code:\r?\nconst jsonExport = await mj\.team\.teamExportEntries\(\{ workspace_id: "test-ws", format: 'json', limit: 5 \}\)\r?\nconst mdExport = await mj\.team\.teamExportEntries\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}format: 'markdown',\r?\n {2}limit: 5,\r?\n\}\)\r?\n\r?\nconst MOCK_DIR = '\/workspace\/memory-journal-mcp\/test-server\/codemode\/cm_team_export'\r?\n\r?\nconst ioExport = await mj\.team\.teamExportMarkdown\(\{\r?\n {2}output_dir: MOCK_DIR,\r?\n {2}limit: 5,\r?\n {2}workspace_id: "test-ws",\r?\n\}\)\r?\n\r?\nconst ioImport = await mj\.team\.teamImportMarkdown\(\{\r?\n {2}source_dir: MOCK_DIR,\r?\n {2}dry_run: true,\r?\n {2}workspace_id: "test-ws",\r?\n\}\)\r?\n\r?\nconst ioExtImport = await mj\.team\.teamImportExternal\(\{\r?\n {2}source_dir: MOCK_DIR,\r?\n {2}source_format: 'obsidian',\r?\n {2}dry_run: true,\r?\n {2}workspace_id: "test-ws",\r?\n\}\)\r?\nif \(!jsonExport\.success\) return \{ success: false, error: jsonExport\.error \}\r?\nif \(!mdExport\.success\) return \{ success: false, error: mdExport\.error \}\r?\n\r?\nreturn \{\r?\n {2}jsonHasData: typeof jsonExport\.data === 'string',\r?\n {2}mdHasData: typeof mdExport\.data === 'string',\r?\n {2}ioExportSuccess: ioExport\.success,\r?\n {2}ioExportedCount: ioExport\.exported_count \?\? 0,\r?\n {2}ioImportSuccess: ioImport\.success,\r?\n {2}ioImportDryRun: ioImport\.dry_run,\r?\n {2}ioExtImportSuccess: ioExtImport\.success,\r?\n\}/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder afterward):\nconst jsonExport = await mj.team.teamExportEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  format: 'json',\n  limit: 5,\n})\nconst mdExport = await mj.team.teamExportEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  format: 'markdown',\n  limit: 5,\n})\nconst tagExport = await mj.team.teamExportEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  format: 'json',\n  tags: ['project'],\n  limit: 5,\n})\n\n// Isolate markdown export/import round-trip to a caller-owned workspace so team_import_markdown\n// does not attempt to overwrite foreign-authored S15-S17 seed fixtures when RBAC is inactive.\nconst IO_WS = 'ws-cm4-team-io'\nconst ioEntry = await mj.team.teamCreateEntry({\n  workspace_id: IO_WS,\n  project_number: 999,\n  content: 'CM4 team IO export/import caller-owned entry',\n  tags: ['cm4-team-io'],\n})\nif (!ioEntry.success) return { success: false, error: ioEntry.error }\n\nconst MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_team_export'\n\nconst ioExport = await mj.team.teamExportMarkdown({\n  output_dir: MOCK_DIR,\n  limit: 5,\n  workspace_id: IO_WS,\n  project_number: 999,\n})\n\nconst ioImport = await mj.team.teamImportMarkdown({\n  source_dir: MOCK_DIR,\n  dry_run: true,\n  workspace_id: IO_WS,\n  project_number: 999,\n})\n\nconst ioExtImport = await mj.team.teamImportExternal({\n  source_dir: MOCK_DIR,\n  source_format: 'obsidian',\n  dry_run: true,\n  workspace_id: IO_WS,\n  project_number: 999,\n})\n\nawait mj.team.teamDeleteEntry({\n  workspace_id: IO_WS,\n  project_number: 999,\n  entry_id: ioEntry.entry.id,\n})\n\nif (!jsonExport.success) return { success: false, error: jsonExport.error }\nif (!mdExport.success) return { success: false, error: mdExport.error }\nif (!tagExport.success) return { success: false, error: tagExport.error }\n\nreturn {\n  jsonHasData: typeof jsonExport.data === 'string',\n  mdHasData: typeof mdExport.data === 'string',\n  tagFilterSuccess: tagExport.success,\n  ioExportSuccess: ioExport.success,\n  ioExportedCount: ioExport.exported_count ?? 0,\n  ioImportSuccess: ioImport.success,\n  ioImportDryRun: ioImport.dry_run,\n  ioExtImportSuccess: ioExtImport.success,\n}"
    );
    fixedContent = fixedContent.replace(
      /\| `mdHasData`[ \t]*\| `true`[ \t]*\|\r?\n\| `ioExportSuccess`/,
      "| `mdHasData`       | `true`   |\n| `tagFilterSuccess` | `true`  |\n| `ioExportSuccess`"
    );
    fixedContent = fixedContent.replace(
      /const matrix = await mj\.team\.teamGetCollaborationMatrix\(\{\}\)/,
      'const matrix = await mj.team.teamGetCollaborationMatrix({\n  workspace_id: "test-ws",\n  project_number: 999,\n})'
    );
    fixedContent = fixedContent.replace(
      /- `team_export_entries\(workspace_id: "test-ws"\)` exports JSON and markdown with filters\r?\n- `team_backup` creates named and auto-named backups/,
      "- `team_export_entries(workspace_id: \"test-ws\")` exports JSON and markdown with filters\n- `team_export_markdown`, `team_import_markdown`, and `team_import_external` complete markdown round-trips within `ALLOWED_IO_ROOTS` for caller-owned workspaces\n- `team_backup` creates named and auto-named backups"
    );
  }
  if (file === 'test-cm-team-aliases.md') {
    fixedContent = fixedContent.replace(
      /let duplicateCaught = false;\r?\ntry \{\r?\n {2}const dup = await mj\.team\.teamAddAuthorAlias\(\{\r?\n {4}alias: 'cm_alias',\r?\n {4}canonical_author: 'cm_canon'\r?\n {2}\}\)\r?\n {2}const __ = dup\.alias\r?\n\} catch \(error\) \{\r?\n {2}duplicateCaught = true;\r?\n\}/,
      "let duplicateCaught = false;\nconst dup = await mj.team.teamAddAuthorAlias({\n  alias: 'cm_alias',\n  canonical_author: 'cm_canon'\n})\nif (dup.success === false && dup.error) {\n  duplicateCaught = true;\n}"
    );
    fixedContent = fixedContent.replace(
      /let notFoundCaught = false;\r?\ntry \{\r?\n {2}const nf = await mj\.team\.teamRemoveAuthorAlias\(\{\r?\n {4}alias: 'cm_alias'\r?\n {2}\}\)\r?\n {2}const __ = nf\.alias\r?\n\} catch \(error\) \{\r?\n {2}notFoundCaught = true;\r?\n\}/,
      "let notFoundCaught = false;\nconst nf = await mj.team.teamRemoveAuthorAlias({\n  alias: 'cm_alias'\n})\nif (nf.success === false && nf.error) {\n  notFoundCaught = true;\n}"
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamAddAuthorAlias` rejects duplicate aliases by throwing an error\./,
      '- `mj.team.teamAddAuthorAlias` rejects duplicate aliases with a structured error (`success: false`).'
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamRemoveAuthorAlias` rejects nonexistent aliases by throwing an error\./,
      '- `mj.team.teamRemoveAuthorAlias` rejects nonexistent aliases with a structured error (`success: false`).'
    );
  }
  if (file === 'test-cm-team-rbac.md') {
    fixedContent = fixedContent.replace(
      /## Phase 28: Team RBAC via Code Mode\r?\n\r?\n### 28\.16 Team Member Management/,
      '## Phase 28: Team RBAC via Code Mode\n\n> [!NOTE]\n> If `mj.team.teamListMembers({})` returns `count: 0`, first-admin RBAC bootstrap is active: `teamAddMember` rejects non-`admin` first members with `QUERY_FAILED`. Verify that guard or bootstrap your active `TEAM_AUTHOR` / OAuth caller identity with `role: \'admin\'` first before adding `cm_test_viewer` (`role: \'viewer\'`). Clean up temporary non-admin test members afterward (`teamRemoveMember` intentionally blocks removing your own caller identity with `VALIDATION_ERROR`).\n\n### 28.16 Team Member Management'
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamAddMember` rejects duplicate usernames by throwing an error\./,
      '- `mj.team.teamAddMember` rejects duplicate usernames with a structured error (`success: false`).'
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamGetMember` rejects nonexistent usernames by throwing an error\./,
      '- `mj.team.teamGetMember` rejects nonexistent usernames with a structured error (`success: false`).'
    );
  }
  if (file === 'test-cm-team-crud-part-2.md') {
    fixedContent = fixedContent.replace(
      /^- `team_search\(workspace_id: "test-ws"\)` filters by text, tags, and combined(?: \(including `max_content_bytes`\))?$/m,
      '- `team_search(workspace_id: "test-ws")` filters by text, tags, and combined (including `max_content_bytes`)'
    );
    fixedContent = fixedContent.replace(
      /^- `cross_team_search` successfully aggregates entries across databases(?: \(supporting `max_content_bytes`\))?$/m,
      '- `cross_team_search` successfully aggregates entries across databases (supporting `max_content_bytes`)'
    );
    fixedContent = fixedContent.replace(
      /const ok = await mj\.team\.teamSearch\(\{ workspace_id: "test-ws", max_content_bytes: 120 \}\); const low = await mj\.team\.teamSearch\(\{ workspace_id: "test-ws", max_content_bytes: 10 \}\); const high = await mj\.team\.teamSearch\(\{ workspace_id: "test-ws", max_content_bytes: 150001 \}\);/,
      'const ok = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 120 }); const low = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 10 }); const high = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 150001 });'
    );
    fixedContent = fixedContent.replace(
      /await mj\.team\.teamSearchByDateRange\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
      'await mj.team.teamSearchByDateRange({\n  workspace_id: "test-ws",\n  project_number: 999,'
    );
  }
  if (file === 'test-cm-team-crud-part-1.md') {
    fixedContent = fixedContent
      .replace(
        /await mj\.team\.teamCreateEntry\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
        'await mj.team.teamCreateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /await mj\.team\.teamSearch\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
        'await mj.team.teamSearch({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /await mj\.team\.teamSearch\(\{ workspace_id: "test-ws" \}\)/,
        'await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999 })'
      );
  }
  if (file === 'test-cm-team-batch.md') {
    fixedContent = fixedContent
      .replace(
        /const bCreated = await mj\.team\.teamBatchCreateEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bCreated = await mj.team.teamBatchCreateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bUpdated = await mj\.team\.teamBatchUpdateEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bUpdated = await mj.team.teamBatchUpdateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bBadAutoIndex = await mj\.team\.teamBatchUpdateEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bBadAutoIndex = await mj.team.teamBatchUpdateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bDeleted = await mj\.team\.teamBatchDeleteEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bDeleted = await mj.team.teamBatchDeleteEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bAliasCreated = await mj\.team\.batchCreate\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bAliasCreated = await mj.team.batchCreate({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bAliasUpdated = await mj\.team\.batchUpdate\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bAliasUpdated = await mj.team.batchUpdate({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bAliasDeleted = await mj\.team\.batchDelete\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bAliasDeleted = await mj.team.batchDelete({\n  workspace_id: "test-ws",\n  project_number: 999,'
      );
  }
  if (file === 'test-cm-admin-batch.md') {
    fixedContent = fixedContent
      .replace(
        / {4}\{ workspace_id: "test-ws", content: 'CM4 batch entry 1' \},\r?\n {4}\{ workspace_id: "test-ws", content: 'CM4 batch entry 2' \}/,
        "    { workspace_id: \"test-ws\", project_number: 999, content: 'CM4 batch entry 1' },\n    { workspace_id: \"test-ws\", project_number: 999, content: 'CM4 batch entry 2' }"
      )
      .replace(
        / {4}\{ workspace_id: "test-ws", content: 'CM4 alias entry 1' \}/,
        "    { workspace_id: \"test-ws\", project_number: 999, content: 'CM4 alias entry 1' }"
      );
  }
  if (file === 'test-cm-session-summary-healing.md') {
    fixedContent = fixedContent
      .replace(
        /Test that when an agent uses the `mj\.team\.(?:teamCreateEntry|createEntry)` alias \(instead of `teamCreateEntry`\), it works\./,
        'Test that when an agent uses the `mj.team.createEntry` alias (instead of `teamCreateEntry`), it works.'
      )
      .replace(
        /\/\/ Test 2: mj\.team\.(?:teamCreateEntry|createEntry) with NO headers\r?\nconst entry2 = await mj\.team\.(?:teamCreateEntry|createEntry)\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        '// Test 2: mj.team.createEntry with NO headers\nconst entry2 = await mj.team.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const entry1 = await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const entry1 = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /- The `mj\.team\.(?:teamCreateEntry|createEntry)` alias resolves correctly to `teamCreateEntry`\./,
        '- The `mj.team.createEntry` alias resolves correctly to `teamCreateEntry`.'
      );
  }
  if (file === 'test-cm-search-advanced-part-1.md') {
    fixedContent = fixedContent
      .replace(
        /await mj\.admin\.batchCreateEntries\(\{ entries: \[\{ content: "test", workspace_id: "test-ws" \}\], auto_index: false \}\)/,
        'await mj.admin.batchCreateEntries({ entries: [{ content: "test", workspace_id: "test-ws", project_number: 999 }], auto_index: false })'
      )
      .replace(
        /## Success Criteria\r?\n\r?\n> \*\*Important:\*\* Copy these success criteria into your internal task artifact and track your progress there\. Do not check off items in this file\.\r?\n*$/,
        [
          '## Success Criteria',
          '',
          '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
          '',
          '- `mj.search.semanticSearch` returns ranked semantic hits with `similarity_threshold`, `limit`, and `max_content_bytes` support.',
          '- `mj.analytics.getStatistics` and `mj.analytics.getCrossProjectInsights` compute accurate aggregates without errors.',
          '- `mj.admin.rebuildVectorIndex` and `mj.admin.addToVectorIndex` index entries cleanly and return structured `{ success: false }` errors for missing IDs.',
          '',
        ].join('\n')
      )
      .replace(
        /- `mj\.analytics\.getStatistics`, `mj\.analytics\.getCrossProjectInsights`, and `mj\.analytics\.analyzeEntryDensity` compute accurate aggregates without errors\./,
        '- `mj.analytics.getStatistics` and `mj.analytics.getCrossProjectInsights` compute accurate aggregates without errors.'
      );
  }
  if (file === 'test-cm-search-advanced-part-2b.md') {
    fixedContent = fixedContent.replace(
      /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: 'CM3 search archiving pagination test' \}\)/,
      "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 search archiving pagination test' })"
    );
  }
  if (file === 'test-cm-crud-part-1b.md') {
    fixedContent = fixedContent.replace(
      /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 update test' \}\)/,
      "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 update test' })"
    );
  }
  if (file === 'test-cm-crud-part-2a.md') {
    fixedContent = fixedContent.replace(
      /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 delete test' \}\)/,
      "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 delete test' })"
    );
  }
  if (file === 'test-cm-crud-part-2b.md') {
    fixedContent = fixedContent
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "CM3 owner test", project_owner: "neverinfamous" \}\)/,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "CM3 owner test", project_owner: "neverinfamous" })'
      )
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "CM3 explicit context",/,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "CM3 explicit context",'
      );
  }
  if (file === 'test-cm-crud-advanced-part-1b.md') {
    fixedContent = fixedContent
      .replace(
        /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 recovery test' \}\)/,
        "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 recovery test' })"
      )
      .replace(
        /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 locking test' \}\)/,
        "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 locking test' })"
      );
  }
  if (file === 'test-cm-workflows.md') {
    fixedContent = fixedContent
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "Code Mode round-trip test"\}\)/,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "Code Mode round-trip test"})'
      )
      .replace(
        /mj\.core\.createEntry\(\{workspace_id: "test-ws", content: "CodeMode search marker XYZ789"/,
        'mj.core.createEntry({workspace_id: "test-ws", project_number: 999, content: "CodeMode search marker XYZ789"'
      );
  }
  if (file === 'test-cm-orchestration.md') {
    fixedContent = fixedContent.replace(
      /const entry = await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}content: 'Code Mode pipeline test/,
      "const entry = await mj.core.createEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'Code Mode pipeline test"
    );
  }
  if (file === 'test-cm-relationships.md') {
    fixedContent = fixedContent
      .replace(
        /const a = await mj\.core\.createEntry\(\{ content: 'CM24 unlink source' \}\)/,
        "const a = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM24 unlink source' })"
      )
      .replace(
        /const b = await mj\.core\.createEntry\(\{ content: 'CM24 unlink target' \}\)/,
        "const b = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM24 unlink target' })"
      );
  }
  if (file === 'test-cm-config-reload.md') {
    fixedContent = fixedContent
      .replace(
        /graph pivots \(`↔N` entry degrees, `→#id` commit refs, `Unlinked`, `Active threads`,(?: `Decision conflicts`,)? `Stale anchors`\)/,
        'graph pivots (`↔N` entry degrees, `→#id` commit refs, `Unlinked`, `Active threads`, `Decision conflicts`, `Stale anchors`)'
      )
      .replace(
        /toolFilter\.filterString === "core,search"` \(`enabledCount: (?:17|18)`\)/,
        'toolFilter.filterString === "core,search"` (`enabledCount: 18`)'
      );
  }
  if (file === 'test-cm-admin-core.md') {
    fixedContent = fixedContent
      .replace(
        /^- `markAnchorsStale` successfully marks anchors as stale[^\n]*$/m,
        '- `markAnchorsStale` successfully marks anchors as stale/invalidated (returning 1-hop `impacted_entries` on `invalidated` transitions) or safely ignores missing entries'
      )
      .replace(
        /await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}content: 'CM4 merge test entry',/,
        "await mj.core.createEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'CM4 merge test entry',"
      );
  }
  if (file === 'test-cm-search-part-1.md') {
    fixedContent = fixedContent.replace(
      /> await mj\.core\.createEntry\(\{\r?\n> {3}workspace_id: "test-ws",(?!\r?\n> {3}project_number:)/,
      '> await mj.core.createEntry({\n>   workspace_id: "test-ws",\n>   project_number: 999,'
    );
  }
  if (file === 'test-cm-team-admin-core.md') {
    fixedContent = fixedContent.replace(
      /const toDelete = await mj\.team\.teamCreateEntry\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
      'const toDelete = await mj.team.teamCreateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,'
    );
  }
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
        '| List audit runs       | `mj.git.listAuditRuns({ workspace_id: "memory-journal-mcp", project_number: 5, audit_kind: "code-quality", model: "Gemini 4 Neon (Medium)", since: "2026-01-01", limit: 5 })` | Lists recorded audit runs matching `model` and `audited_at >= since` sorted `audited_at DESC, id DESC` (`runs`, `total`) |'
      )
      .replace(
        /- \*\*Numeric & monotonic bounds:\*\* [^\n]+/,
        '- **Numeric & monotonic bounds:** `maxCount` rejects `0`, `-1`, `\'abc\'`, and `> 10000` (`> 5000` for `getUnreleasedCommits`); `checkEntryStaleness` rejects `entry_id <= 0`, non-integer `entry_id`, `entry_ids: []` / `> 25`, invalid `status_filter`, mutual-exclusion combos (`entry_id` + `entry_ids` or `status_filter`, `entry_ids` + `status_filter`), `limit <= 0`, and `limit > 50`; `recordAuditRun` rejects `outcome: "converged"` with `pass_count: 1` or non-zero `open_counts` (including `low`), `outcome: "findings_open"` with zero `open_counts`, and foreign/missing `entry_id` (`RESOURCE_NOT_FOUND`), auto-infers `tier: "domain"` for built-in `KNOWN_DOMAIN_AUDIT_SET` slugs (`test-audit`, `dynamic-test`, `fuzz-test`, etc.), and normalizes `open_counts.medium` → `moderate`; `listAuditRuns` rejects `limit: 0` / `501` and invalid `since` values (`"2026-02-30"`, `"bad-date"`).'
      )
      .replace(
        /- \*\*String & git safety guards:\*\* [^\n]+/,
        '- **String & git safety guards:** `searchCommits` rejects empty or missing `query` (`>= 1` char); `getCommitHistory` / `getReleaseInfo` reject leading-hyphen `ref` values (`--exec=...`, `--help`) and path traversal (`../../etc/passwd`); `recordAuditRun` / `listAuditRuns` reject invalid `model` (control chars, blank/whitespace, `> 128` chars); `recordAuditRun` / `getAuditTrust` reject unresolvable `head_sha` and unsafe `scope_paths`/`paths` (`../etc`, `//server/share`, `file:ads`); unregistered `workspace_id: "test-ws"` rejects instead of falling back to `process.cwd()`.'
      );
  }
  if (file === 'test-cm-team-vector-errors-part-2.md') {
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
      );
  }
  return fixedContent;
}
